import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import ipaddr from 'ipaddr.js';

const ipv6Public = ipaddr.parse('2000::');
const ipv6Excluded = ['2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20']
  .map((range) => ipaddr.parseCIDR(range));
const ipv4Excluded = ['192.0.0.0/24', '192.88.99.0/24', '198.18.0.0/15',
  '192.0.2.0/24', '198.51.100.0/24', '203.0.113.0/24', '240.0.0.0/4']
  .map((range) => ipaddr.parseCIDR(range));

export function webUrl(input) {
  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) {
    throw new Error('認証情報と非標準ポートを含まない HTTP(S) URL を指定してください。');
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host.includes('.') && !host.startsWith('[') ||
      /\.(localhost|local|internal|home\.arpa|test|invalid|example)$/.test(host) ||
      host.endsWith('.onion')) {
    throw new Error('公開ホストを指定してください。');
  }
  return url;
}

function isPublic(address) {
  const ip = ipaddr.process(address);
  if (ip.range() !== 'unicast') return false;
  if (ip.kind() === 'ipv4') return !ipv4Excluded.some((range) => ip.match(range));
  return ip.match(ipv6Public, 3) && !ipv6Excluded.some((range) => ip.match(range));
}

async function resolvePublic(url) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const family = net.isIP(host);
  const answers = family ? [{ address: host, family }] : await lookup(host, { all: true });
  if (!answers.length || answers.some(({ address }) => !isPublic(address))) {
    throw new Error('公開 IP アドレスへの接続のみ許可されています。');
  }
  return answers.find((answer) => answer.family === 4) ?? answers[0];
}

export async function validateDestination(input) {
  const url = webUrl(input);
  await resolvePublic(url);
  return url;
}

// Use the checked IP for the connection while preserving the HTTP Host and TLS name.
export async function requestPublic(input, { headers, method = 'GET', signal } = {}, body) {
  const url = webUrl(input);
  const target = await resolvePublic(url);
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.request(url, {
      agent: false,
      headers,
      method,
      signal,
      lookup: (_host, options, callback) => options.all
        ? callback(null, [target])
        : callback(null, target.address, target.family),
    }, resolve);
    request.on('error', reject);
    request.setTimeout(20_000, () => request.destroy(new Error('接続タイムアウト')));
    if (body) body.pipe(request);
    else request.end();
  });
}

const hopHeaders = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

function endToEnd(headers) {
  const copy = { ...headers };
  const named = (headers.connection ?? '').toLowerCase().split(',').map((key) => key.trim());
  for (const key of [...hopHeaders, ...named]) delete copy[key];
  return copy;
}

export function createOutboundProxy() {
  const server = http.createServer(async (request, response) => {
    const signal = AbortSignal.timeout(60_000);
    try {
      const url = webUrl(request.url);
      if (url.protocol !== 'http:') throw new Error('HTTP プロキシの対象外です。');
      const upstream = await requestPublic(url, {
        headers: { ...endToEnd(request.headers), host: url.host },
        method: request.method,
        signal,
      }, request);
      response.on('close', () => upstream.destroy());
      upstream.on('error', () => response.destroy());
      response.writeHead(upstream.statusCode, endToEnd(upstream.headers));
      upstream.pipe(response);
    } catch {
      if (!response.headersSent) response.writeHead(502).end();
    }
  });

  server.on('connect', async (request, client, head) => {
    let upstream;
    client.on('error', () => upstream?.destroy());
    client.on('close', () => upstream?.destroy());
    try {
      if (!/^(?:\[[\da-f:.]+\]|[\da-z.-]+):443$/i.test(request.url)) {
        throw new Error('CONNECT の接続先は HTTPS の標準ポートに限られます。');
      }
      const { address } = await resolvePublic(webUrl(`https://${request.url}/`));
      if (client.destroyed) return;
      upstream = net.connect({ host: address, port: 443 });
      upstream.setTimeout(60_000, () => upstream.destroy());
      upstream.on('error', () => client.destroy());
      upstream.on('close', () => client.destroy());
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(client).pipe(upstream);
      });
    } catch {
      client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    }
  });

  return server;
}
