import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { createOutboundProxy, validateDestination } from './network.js';
import { replayResources, rewriteSnapshot } from './resources.js';
import { launchBrave, navigate } from './navigation.js';
import { captureViewport } from './viewport.js';
import { openProfiles, prepareImages } from './images.js';
import { compress, selectCompression } from './compression.js';

const host = '127.0.0.1';
const port = Number(process.env.PORT || 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT が無効です。');
const applicationOrigin = `http://${host}:${port}`;
const executablePath = process.env.BRAVE_PATH || process.env.BRAVE_EXECUTABLE_PATH ||
  fileURLToPath(new URL('../../../SKP/skp-virtual-browser/output/brave-comparison/src/out/SkpRelease/brave',
    import.meta.url));
const serializerUrl = new URL('./rrweb-snapshot.umd.cjs', import.meta.resolve('rrweb-snapshot'));
const replayModule = import.meta.resolve('@rrweb/replay');
const serializer = await readFile(serializerUrl, 'utf8');
const staticFiles = new Map([
  ['/', [new URL('../public/index.html', import.meta.url), 'text/html; charset=utf-8']],
  ['/brotli/index.js', [new URL(import.meta.resolve('brotli-dec-wasm')), 'text/javascript; charset=utf-8']],
  ['/brotli/pkg/brotli_dec_wasm.js', [new URL(import.meta.resolve('brotli-dec-wasm/web')), 'text/javascript; charset=utf-8']],
  ['/brotli/pkg/brotli_dec_wasm_bg.wasm', [new URL(import.meta.resolve('brotli-dec-wasm/web/bg.wasm')), 'application/wasm']],
  ['/app.js', [new URL('../public/app.js', import.meta.url), 'text/javascript; charset=utf-8']],
  ['/app.css', [new URL('../public/app.css', import.meta.url), 'text/css; charset=utf-8']],
  ['/replay.js', [new URL('./replay.umd.cjs', replayModule), 'text/javascript; charset=utf-8']],
  ['/replay.css', [new URL('./style.css', replayModule), 'text/css; charset=utf-8']],
]);

const csp = [
  "default-src 'none'", "script-src 'self' 'wasm-unsafe-eval'", "style-src 'self' 'unsafe-inline' blob:",
  "img-src 'self' data: blob:", "font-src 'self' data: blob:", "media-src 'self' data: blob:",
  `connect-src 'self' ws://${host}:${port}`, "frame-src 'self' about:",
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join('; ');

function listen(server, listenPort) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, host, () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

const outboundProxy = createOutboundProxy();
const proxyPort = await listen(outboundProxy, 0);
let browserPromise;
let shuttingDown = false;

function getBrowser() {
  if (shuttingDown) return Promise.reject(new Error('サーバを終了しています。'));
  browserPromise ??= launchBrave(executablePath, [
    `--proxy-server=http://${host}:${proxyPort}`,
    '--proxy-bypass-list=<-loopback>',
    `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ${host}`,
    '--disable-quic',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  ]).then((browser) => {
    browser.once('disconnected', () => { browserPromise = undefined; });
    return browser;
  }).catch((error) => {
    browserPromise = undefined;
    throw error;
  });
  return browserPromise;
}

function send(socket, data) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(data));
}

function metricsFor(url) {
  return {
    url, fullSnapshotBytes: 0, eventTransferBytes: 0,
    externalResourceBytes: 0, domAcquisitionMs: null, domReconstructionMs: null,
    totalTransferBytes: 0, archiveBytes: null,
    eventCount: 0, transferredEventCount: 0, lcpMs: null, captureReason: null,
  };
}

let active;
function publishMetrics(session, reason) {
  const snapshot = JSON.stringify(session.metrics);
  if (reason === 'update' && snapshot === session.lastReport) return;
  session.lastReport = snapshot;
  send(session.socket, { type: 'metrics', requestId: session.requestId, metrics: session.metrics });
}

function logTiming(session, client, failure) {
  if (session.logged) return;
  session.logged = true;
  const { requestId, metrics, timings } = session;
  const { url, captureReason, eventTransferBytes, externalResourceBytes,
    imageCount, webpQualities, imageDetails } = metrics;
  const roundTripTransferResidualMs = client?.requestToReceiveMs !== undefined &&
      timings.requestToArchiveReadyMs !== undefined
    ? client.requestToReceiveMs - timings.requestToArchiveReadyMs
    : undefined;
  console.info(JSON.stringify({
    type: 'dom-timing', requestId, url, totalTransferBytes: metrics.totalTransferBytes,
    archiveBytes: metrics.archiveBytes, compression: session.compression,
    measuredCompression: session.measuredCompression, eventTransferBytes, externalResourceBytes,
    imageCount, webpQualities, imageDetails, server: timings, captureReason: captureReason ?? undefined,
    client, roundTripTransferResidualMs, failure,
  }));
}

function notify(session, type, payload = {}) {
  if (active === session) send(session.socket, { type, requestId: session.requestId, ...payload });
}

function finish(session) {
  if (!session || active !== session) return;
  active = undefined;
  session.controller.abort();
  clearInterval(session.interval);
  void session.context?.close().catch(() => {});
  if (session.timings.requestToSnapshotReadyMs !== undefined) {
    logTiming(session, undefined, 'クライアントの計測結果を受信できませんでした');
  }
}

async function capture(session) {
  const signal = session.controller.signal;
  const { timings, receivedAt } = session;
  const url = await validateDestination(session.metrics.url);
  signal.throwIfAborted();
  const browser = await getBrowser();
  signal.throwIfAborted();
  session.context = await browser.createBrowserContext();
  if (signal.aborted) {
    await session.context.close();
    return;
  }

  const page = await session.context.newPage();
  await page.setBypassServiceWorker(true);
  await page.setRequestInterception(true);
  page.on('request', (request) => {
    const permit = /^(?:https?:|data:|blob:|about:blank$)/i.test(request.url());
    void (permit ? request.continue() : request.abort()).catch(() => {});
  });
  page.on('error', (error) => {
    if (signal.aborted) return;
    logTiming(session, undefined, error.message);
    notify(session, 'error', { message: error.message });
    finish(session);
  });

  const responses = new Map();
  page.on('response', (response) => {
    const request = response.request();
    if (request.resourceType() !== 'image' || !response.ok()) return;
    responses.set(response.url(), response);
    for (const redirect of request.redirectChain()) responses.set(redirect.url(), response);
  });
  const profile = repository.find(url.href);
  const saved = repository.findCompression(url.href, session.clientId, 'auto');
  const navigationStartedAt = performance.now();
  timings.serverRequestMs = navigationStartedAt - receivedAt;
  const { candidate, reason, startedAt } = await navigate(page, url.href, profile?.lcp?.xpath, signal);
  timings.pageLoadMs = performance.now() - navigationStartedAt;
  signal.throwIfAborted();
  const finalUrl = page.url();
  const metrics = session.metrics;
  metrics.finalUrl = finalUrl;
  metrics.captureReason = reason;
  metrics.lcpMs = candidate?.startTime ?? null;
  metrics.lcpXPath = candidate?.xpath ?? null;
  if (Number.isFinite(candidate?.startTime)) timings.lcpMs = candidate.startTime;
  const captureStartedAt = performance.now();
  timings.navigationToCaptureStartMs = captureStartedAt - startedAt;
  timings.requestToCaptureStartMs = captureStartedAt - receivedAt;
  const snapshot = await captureViewport(page, serializer);
  signal.throwIfAborted();
  timings.domAcquisitionMs = performance.now() - captureStartedAt;
  if (!profile?.images) notify(session, 'status', { message: '画像の WebP 品質を計測しています', finalUrl });
  const transfer = await prepareImages(page, snapshot.images, responses, profile?.images, signal, timings);
  signal.throwIfAborted();
  if (!profile?.images && transfer.measured) {
    repository.save(url.href, finalUrl, candidate, transfer.profiles);
  }
  session.images = transfer.images;
  session.placements = transfer.placements;
  session.assets = transfer.assets;
  session.externalUrls = new Map();
  metrics.imageCount = transfer.assets.size;
  metrics.imageDetails = transfer.details;
  metrics.webpQualities = transfer.qualities;
  metrics.eventCount = snapshot.events.length;
  const events = snapshot.events;
  for (const event of events) rewriteSnapshot(event, snapshot.base, session);
  const resources = [];
  const bodies = [];
  for await (const { id, type, body } of replayResources(session)) {
    resources.push({ id, contentType: type, byteLength: body.length });
    bodies.push(body);
  }
  signal.throwIfAborted();
  metrics.fullSnapshotBytes = Buffer.byteLength(JSON.stringify(events[1]));
  const header = Buffer.from(JSON.stringify({ requestId: session.requestId, events, resources }));
  if (header.length > 64 * 1024 * 1024) throw new Error('DOM の送信サイズ上限を超えました。');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(header.length);
  const payload = Buffer.concat([length, header, ...bodies]);
  timings.requestToSnapshotReadyMs = performance.now() - receivedAt;
  session.measuredCompression = !saved;
  if (!saved) notify(session, 'status', { message: '圧縮後のバイト数を比較しています', finalUrl });
  const startedCompressionAt = performance.now();
  const { selected, archive, candidates } = saved
    ? { selected: saved, archive: await compress(payload, saved) }
    : await selectCompression(payload, signal);
  signal.throwIfAborted();
  const elapsed = performance.now() - startedCompressionAt;
  if (saved) {
    timings.compressMs = elapsed;
  } else {
    timings.compressionSelectionMs = elapsed;
    repository.saveCompression(url.href, session.clientId, 'auto', selected);
  }
  session.compression = selected;
  metrics.archiveBytes = archive.length;
  metrics.totalTransferBytes = archive.length;
  timings.requestToArchiveReadyMs = performance.now() - receivedAt;
  notify(session, 'archive', { ...selected, candidates });
  session.socket.send(archive);
  metrics.transferredEventCount = events.length;
  metrics.eventTransferBytes = length.length + header.length;
  metrics.externalResourceBytes = payload.length - metrics.eventTransferBytes;
  publishMetrics(session, 'snapshot');
  notify(session, 'status', { message: 'ビューポートを表示しています', finalUrl });
  session.assets.clear();
  session.externalUrls.clear();
  session.images.clear();
  session.placements.clear();
  await session.context.close();
  session.context = undefined;
}

const server = http.createServer(async (request, response) => {
  if (request.headers.host !== `${host}:${port}` || request.method !== 'GET') {
    response.writeHead(403).end();
    return;
  }
  try {
    const url = new URL(request.url, applicationOrigin);
    const file = staticFiles.get(url.pathname);
    if (file) {
      const [path, contentType] = file;
      const body = await readFile(path);
      response.writeHead(200, {
        'Content-Type': contentType,
        'Content-Security-Policy': csp,
        'X-Content-Type-Options': 'nosniff',
      }).end(body);
      return;
    }
    if (url.pathname === '/favicon.ico') {
      response.writeHead(204).end();
      return;
    }
    response.writeHead(404).end();
  } catch (error) {
    if (!response.destroyed) console.warn('リソースの配信に失敗しました。', error.message);
    if (response.headersSent) response.destroy();
    else if (!response.destroyed) response.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
      .end('取得できませんでした。');
  }
});

const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 32_768 });
server.on('upgrade', (request, socket, head) => {
  if (request.url !== '/ws' || request.headers.host !== `${host}:${port}` ||
      request.headers.origin !== applicationOrigin || wss.clients.size > 0) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws));
});

wss.on('connection', (socket) => {
  socket.on('error', () => {});
  socket.on('close', () => finish(active?.socket === socket ? active : undefined));
  socket.on('message', (raw) => {
    const receivedAt = performance.now();
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!message || !Number.isSafeInteger(message.requestId)) return;
    if (message.type === 'report-timing') {
      if (active?.socket !== socket || active.requestId !== message.requestId || active.logged ||
          active.timings.requestToSnapshotReadyMs === undefined) return;
      const client = {};
      for (const key of ['requestToReceiveMs', 'requestToDrawEndMs', 'deserializeMs',
        'domReconstructionMs', 'drawAndCompositeMs', 'decompressMs']) {
        if (Number.isFinite(message[key]) && message[key] >= 0) client[key] = message[key];
      }
      const failure = typeof message.failure === 'string' ? message.failure
        : client.requestToDrawEndMs === undefined ? '描画完了の計測値がありません' : undefined;
      if (client.domReconstructionMs !== undefined) {
        active.metrics.domReconstructionMs = Math.round(client.domReconstructionMs * 100) / 100;
        publishMetrics(active, 'reconstruction');
      }
      logTiming(active, client, failure);
      return;
    }
    if (message.type !== 'navigate' || typeof message.url !== 'string') return;
    finish(active);
    const session = {
      requestId: message.requestId, socket, receivedAt, timings: {},
      clientId: typeof message.clientId === 'string' ? message.clientId : 'default',
      controller: new AbortController(), metrics: metricsFor(message.url),
    };
    active = session;
    session.interval = setInterval(() => publishMetrics(session, 'update'), 1000);
    notify(session, 'status', { message: '対象ページを取得しています' });
    void capture(session)
      .catch((error) => {
        if (session.controller.signal.aborted) return;
        logTiming(session, undefined, error.message);
        notify(session, 'error', { message: error.message });
        finish(session);
      });
  });
});

const repository = openProfiles();
await getBrowser();
await listen(server, port);
console.log(`${applicationOrigin} で起動中`);

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  finish(active);
  for (const socket of wss.clients) socket.terminate();
  server.close();
  try {
    await (await browserPromise)?.close();
  } catch {
    // Browser launch may already have failed.
  } finally {
    repository.close();
    outboundProxy.close();
  }
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
