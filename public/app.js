import brotli from '/brotli/index.js';

const clientId = localStorage.getItem('domClientId') ?? crypto.randomUUID();
localStorage.setItem('domClientId', clientId);

const form = document.querySelector('#navigate');
const urlInput = document.querySelector('#url');
const button = form.querySelector('button');
const status = document.querySelector('#status');
const viewport = document.querySelector('#viewport');
const target = document.querySelector('#target');
const metricFields = document.querySelectorAll('[data-metric]');
const placeholder = document.querySelector('#placeholder');
const formatter = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 2 });
// rrweb 2.2.2 EventType.FullSnapshot
const fullSnapshotType = 2;
let socket;
let requestId = 0;
let replayer;
let timing;
let lastUrl;

function updateMetrics(metrics = {}) {
  target.textContent = lastUrl ?? metrics.url ?? '—';
  for (const field of metricFields) {
    const key = field.dataset.metric;
    const unit = key.endsWith('Bytes') ? ' bytes' : key.endsWith('Ms') ? ' ms' : '';
    field.textContent = metrics[key] == null ? '—' : formatter.format(metrics[key]) + unit;
  }
}

function reportTiming(result) {
  if (result.requestId !== requestId || socket.readyState !== WebSocket.OPEN) return;
  try {
    socket.send(JSON.stringify({ type: 'report-timing', ...result }));
  } catch (error) {
    console.warn('計測結果を送信できませんでした', error);
  }
}

function createReplayer(timing) {
  const player = new rrwebReplay.Replayer([], {
    root: viewport,
    liveMode: true,
    mouseTail: false,
    triggerFocus: false,
    useVirtualDom: false,
    pauseAnimation: false,
    UNSAFE_replayCanvas: false,
    insertStyleRules: ['html, body { overflow: hidden !important; }'],
  });
  player.iframe.title = '再構築した Web ページ';
  player.enableInteract();
  const preventNavigation = (event) => {
    if (event.target.closest?.('a, area, button, input[type=submit]')) event.preventDefault();
  };
  player.on('fullsnapshot-rebuilded', () => {
    const rebuiltAt = performance.now();
    const { requestId, sentAt, receivedAt, fullSnapshotStart, deserializeMs, decompressMs } = timing;
    const domReconstructionMs = rebuiltAt - fullSnapshotStart;
    // 再構築された DOM の描画機会を挟んで完了時刻を取得する。
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const drawEndedAt = performance.now();
      reportTiming({
        requestId, requestToReceiveMs: receivedAt - sentAt,
        requestToDrawEndMs: drawEndedAt - sentAt, deserializeMs, decompressMs,
        domReconstructionMs, drawAndCompositeMs: drawEndedAt - rebuiltAt,
      });
    }));
    const doc = player.iframe.contentDocument;
    doc.addEventListener('click', preventNavigation, { capture: true });
  });
  player.iframe.setAttribute('scrolling', 'no');
  player.startLive(Date.now() - 100);
  return player;
}

function resolveResources(transfer) {
  const { resources, urls } = transfer;
  const reference = /domtrans-resource:(\d+)/g;

  function replace(value) {
    return value.replace(reference, (_, id) => {
      if (urls.has(id)) return urls.get(id);
      const resource = resources.get(id);
      if (!resource) return 'data:,';
      // 循環する @import を止めるため、依存先の処理に入る前に登録する。
      urls.set(id, 'data:,');
      const { contentType, bytes } = resource;
      const body = contentType.startsWith('text/css') ? replace(new TextDecoder().decode(bytes)) : bytes;
      const url = URL.createObjectURL(new Blob([body], { type: contentType }));
      urls.set(id, url);
      return url;
    });
  }

  function visit(node) {
    for (const [key, value] of Object.entries(node.attributes ?? {})) {
      if (typeof value === 'string') node.attributes[key] = replace(value);
    }
    if (node.isStyle && node.textContent) node.textContent = replace(node.textContent);
    for (const child of node.childNodes ?? []) visit(child);
  }

  for (const event of transfer.events) {
    if (event.type === fullSnapshotType) visit(event.data.node);
  }
  resources.clear();
}

async function decompress(format, data) {
  if (format === 'brotli') {
    const decoder = await brotli;
    return decoder.decompress(new Uint8Array(data));
  }
  if (!['gzip', 'deflate', 'deflate-raw'].includes(format)) throw new Error('未対応の圧縮形式です');
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream(format));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function receiveSnapshot(data, receivedAt) {
  const startedAt = performance.now();
  const headerLength = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0);
  let offset = 4 + headerLength;
  if (offset > data.byteLength) throw new Error('ヘッダーのサイズが不正です。');
  const header = JSON.parse(new TextDecoder().decode(data.subarray(4, offset)));
  if (header.requestId !== requestId) return;
  const transfer = timing;
  transfer.receivedAt = receivedAt;
  transfer.events = header.events;
  for (const { id, contentType, byteLength } of header.resources) {
    if (!Number.isSafeInteger(byteLength) || byteLength < 0 || offset + byteLength > data.byteLength) {
      throw new Error('リソースの受信サイズが一致しません。');
    }
    transfer.resources.set(id, { contentType, bytes: data.subarray(offset, offset + byteLength) });
    offset += byteLength;
  }
  if (offset !== data.byteLength) throw new Error('転送データのサイズが一致しません。');
  transfer.deserializeMs = performance.now() - startedAt;
  resolveResources(transfer);
  replayer = createReplayer(transfer);
  for (const event of transfer.events) {
    if (event.type === fullSnapshotType) transfer.fullSnapshotStart = performance.now();
    replayer.addEvent(event);
  }
  transfer.events.length = 0;
}

async function receiveCompressed(data, receivedAt) {
  const transfer = timing;
  const header = transfer?.header;
  if (!header) return;
  transfer.header = undefined;
  try {
    const bytes = await decompress(header.format, data);
    if (transfer !== timing) return;
    transfer.decompressMs = performance.now() - receivedAt;
    receiveSnapshot(bytes, receivedAt);
  } catch (error) {
    if (transfer !== timing) return;
    status.textContent = `受信失敗(${error.message})`;
    reportTiming({ requestId, failure: error.message, requestToReceiveMs: receivedAt - transfer.sentAt });
  }
}

function connect() {
  socket = new WebSocket(`ws://${location.host}/ws`);
  socket.binaryType = 'arraybuffer';
  socket.addEventListener('open', () => {
    status.textContent = '表示するページの URL を入力してください';
    button.disabled = false;
  });
  socket.addEventListener('close', () => {
    status.textContent = '代理サーバとの接続が切れました。ページを再読み込みしてください。';
    button.disabled = true;
  });
  socket.addEventListener('message', ({ data }) => {
    const receivedAt = performance.now();
    if (data instanceof ArrayBuffer) {
      void receiveCompressed(data, receivedAt);
      return;
    }
    const message = JSON.parse(data);
    if (message.requestId !== requestId) return;
    switch (message.type) {
      case 'archive':
        if (message.candidates) {
          console.table(message.candidates, ['format', 'level', 'bytes']);
          console.info('採用した圧縮設定', message.format, message.level);
        }
        timing.header = message;
        break;
      case 'status':
        status.textContent = message.message;
        if (message.finalUrl) {
          lastUrl = message.finalUrl;
          target.textContent = lastUrl;
        }
        break;
      case 'error':
        status.textContent = message.message;
        break;
      case 'metrics':
        updateMetrics(message.metrics);
        break;
    }
  });
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  if (socket.readyState !== WebSocket.OPEN) return;
  const url = urlInput.value.trim();
  if (!/^https?:\/\//i.test(url)) {
    status.textContent = 'HTTP(S) URL を入力してください。';
    return;
  }

  requestId += 1;
  replayer?.destroy();
  replayer = undefined;
  for (const url of timing?.urls.values() ?? []) URL.revokeObjectURL(url);
  lastUrl = url;
  placeholder.hidden = true;
  updateMetrics();
  timing = {
    requestId, sentAt: performance.now(), deserializeMs: 0,
    resources: new Map(), urls: new Map(),
  };
  socket.send(JSON.stringify({ type: 'navigate', requestId, url, clientId }));
});

connect();
