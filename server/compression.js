import { promisify } from 'node:util';
import { brotliCompress, constants, deflate, deflateRaw, gzip } from 'node:zlib';

const codecs = {
  gzip: promisify(gzip),
  deflate: promisify(deflate),
  'deflate-raw': promisify(deflateRaw),
};
const brotli = promisify(brotliCompress);

export function compress(payload, { format, level }) {
  if (format === 'brotli') {
    return brotli(payload, { params: { [constants.BROTLI_PARAM_QUALITY]: level } });
  }
  return codecs[format](payload, { level });
}

export async function selectCompression(payload, signal) {
  const candidates = [];
  let best;
  for (const format of ['gzip', 'deflate', 'deflate-raw', 'brotli']) {
    const maxLevel = format === 'brotli' ? 11 : 9;
    for (let level = 0; level <= maxLevel; level++) {
      signal.throwIfAborted();
      const selected = { format, level };
      const archive = await compress(payload, selected);
      candidates.push({ ...selected, bytes: archive.length });
      // 同じサイズなら先に試した条件を採用する。
      if (!best || archive.length < best.archive.length) {
        best = { selected, archive };
      }
    }
  }
  signal.throwIfAborted();
  return { ...best, candidates };
}
