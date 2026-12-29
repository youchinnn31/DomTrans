import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { generate, parse, walk } from 'css-tree';
import { EventType } from '@rrweb/types';
import { requestPublic, webUrl } from './network.js';

const maxBytes = 24 * 1024 * 1024;

function resourceUrl(value, base, session, allowExternal = false) {
  if (value.startsWith('#') || !value.trim()) return value;
  try {
    const url = new URL(value, base);
    const image = session.images.get(url.href);
    if (image !== undefined) return `domtrans-resource:${image}`;
    if (!allowExternal) return 'data:,';
    if (url.protocol === 'data:') return value;
    webUrl(url);
    const hash = url.hash;
    url.hash = '';
    let id = session.externalUrls.get(url.href);
    if (id === undefined) {
      id = String(session.assets.size);
      session.externalUrls.set(url.href, id);
      session.assets.set(id, url);
    }
    return `domtrans-resource:${id}${hash}`;
  } catch {
    return 'data:,';
  }
}

export function rewriteCss(css, convertUrl, context = 'stylesheet') {
  const ast = parse(css, { context, parseCustomProperty: true });
  walk(ast, {
    enter(node) {
      if (node.type === 'Url') {
        const external = this.atrule?.name.toLowerCase() === 'font-face' ||
          this.atrule?.name.toLowerCase() === 'import';
        node.value = convertUrl(node.value, external);
      }
      if (node.type === 'Atrule' && node.name.toLowerCase() === 'import') {
        const target = node.prelude?.children.first;
        if (target?.type === 'String') target.value = convertUrl(target.value, true);
      }
      if (node.type === 'Function' && /^(?:-webkit-)?image-set$/i.test(node.name)) {
        for (const child of node.children) {
          if (child.type === 'String') child.value = convertUrl(child.value);
        }
      }
    },
  });
  return generate(ast);
}

const resourceAttributes = new Set(['src', 'rr_src', 'poster', 'background', 'href', 'xlink:href']);
const sourceLessTags = new Set(['iframe', 'frame', 'script', 'base', 'embed', 'object']);
const blockedAttributes = new Set(['http-equiv', 'srcdoc', 'action', 'formaction', 'ping', 'integrity']);

// 切り出した画像を、元の要素内の描画位置と倍率で表示する。
function placeImages(node, { image, background }) {
  const attributes = node.attributes;
  const styles = [];
  if (image) {
    const { id, layout, crop } = image;
    // src があると再生側の DPR によって 1x の候補として選ばれる。
    delete attributes.src;
    attributes.srcset = `domtrans-resource:${id} ${layout.pixelScale}x`;
    styles.push(`width:${layout.width}`, `height:${layout.height}`, 'object-fit:none',
      `object-position:${crop.offsetX}px ${crop.offsetY}px`);
  }
  if (background) {
    const { id, layout, crop } = background;
    const { width, height } = crop.extract;
    styles.push(`background-image:url("domtrans-resource:${id}")`,
      `background-size:${width / layout.pixelScale}px ${height / layout.pixelScale}px`,
      `background-position:${crop.offsetX}px ${crop.offsetY}px`, 'background-repeat:no-repeat');
  }
  attributes.style = [attributes.style, ...styles.map(style => style + ' !important')].join(';');
}

export function rewriteSnapshot(event, base, session) {
  if (event.type !== EventType.FullSnapshot) return;
  const convertUrl = (value, external) => resourceUrl(value, base, session, external);

  function css(value, context) {
    try {
      return rewriteCss(value, convertUrl, context);
    } catch {
      return '';
    }
  }

  function visit(node, parent) {
    const tag = node.tagName;
    for (const [name, value] of Object.entries(node.attributes ?? {})) {
      const key = name.toLowerCase();
      if (key.startsWith('on') || blockedAttributes.has(key) ||
          (key.startsWith('data-') && /(?:src|lazy|background|image|poster)/.test(key)) ||
          ['srcset', 'imagesrcset', 'data', 'imagesizes'].includes(key)) {
        delete node.attributes[name];
      } else if (typeof value === 'string') {
        if (key === '_csstext') node.attributes[name] = css(value);
        else if (key === 'style') node.attributes[name] = css(value, 'declarationList');
        else if (resourceAttributes.has(key)) {
          if (sourceLessTags.has(tag)) delete node.attributes[name];
          else if (tag === 'a' || tag === 'area') node.attributes[name] = '#';
          else node.attributes[name] = convertUrl(value, tag === 'link' && node.attributes.rel === 'stylesheet');
        } else if (/url\(/i.test(value) && /^(?:fill|stroke|mask|filter|clip-path|marker(?:-.+)?)$/.test(key)) {
          node.attributes[name] = css(value, 'value');
        }
      }
    }
    const placement = session.placements?.get(node.id);
    if (placement) placeImages(node, placement);
    if (typeof node.textContent === 'string' && (node.isStyle || parent === 'style')) {
      node.textContent = css(node.textContent);
    }
    for (const child of node.childNodes ?? []) visit(child, tag);
  }
  visit(event.data.node);
}

const redirects = new Set([301, 302, 303, 307, 308]);
const decoders = { gzip: gunzipSync, deflate: inflateSync, br: brotliDecompressSync };

export async function getAsset(url, signal, remaining = 5) {
  const upstream = await requestPublic(url, {
    signal,
    headers: { 'accept-encoding': 'identity', accept: 'text/css,image/*,font/*,*/*;q=0.1' },
  });
  try {
    if (redirects.has(upstream.statusCode) && upstream.headers.location && remaining > 0) {
      upstream.destroy();
      return getAsset(new URL(upstream.headers.location, url), signal, remaining - 1);
    }
    if (upstream.statusCode !== 200) throw new Error(`HTTP ${upstream.statusCode}`);
    let type = (upstream.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (type === 'application/octet-stream') {
      const font = url.pathname.match(/\.(woff2?|ttf|otf)$/i)?.[1];
      if (font) type = `font/${font.toLowerCase()}`;
    }
    if (!/^(?:image\/|font\/|text\/css$|application\/(?:font[-\w]*|x-font[-\w]*|vnd\.ms-fontobject)$)/.test(type)) {
      throw new Error('リプレイ対象外のリソース形式です。');
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of upstream) {
      bytes += chunk.length;
      if (bytes > maxBytes) throw new Error('リソースのサイズ上限を超えました。');
      chunks.push(chunk);
    }
    let body = Buffer.concat(chunks, bytes);
    const encoding = upstream.headers['content-encoding'];
    if (encoding && encoding !== 'identity') {
      if (!Object.hasOwn(decoders, encoding)) throw new Error('未対応の Content-Encoding です。');
      body = decoders[encoding](body, { maxOutputLength: maxBytes });
    }
    return { body, type, url };
  } finally {
    upstream.destroy();
  }
}

// CSS の @import と @font-face は処理中に同じ Map に追加する。
export async function* replayResources(session) {
  const signal = session.controller.signal;
  for (const [id, source] of session.assets) {
    signal.throwIfAborted();
    try {
      const asset = source instanceof URL
        ? await getAsset(source, AbortSignal.any([signal, AbortSignal.timeout(20_000)]))
        : await source;
      if (!asset || (source instanceof URL && asset.type.startsWith('image/'))) continue;
      if (asset.type === 'text/css') {
        const css = rewriteCss(asset.body.toString('utf8'),
          (value, external) => resourceUrl(value, asset.url, session, external));
        yield { id, type: 'text/css;charset=utf-8', body: Buffer.from(css) };
      } else {
        yield { id, type: asset.type, body: asset.body };
      }
    } catch (error) {
      signal.throwIfAborted();
      console.warn('リソースの取得に失敗しました。', error.message);
    }
  }
}
