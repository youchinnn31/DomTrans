import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createPool, MIN_SIDE } from 'bytecut-ssimulacra2';
import sharp from 'sharp';
import { getAsset } from './resources.js';
import { imageCrop } from './image-geometry.js';

const maxBytes = 24 * 1024 * 1024;
const options = { limitInputPixels: 16 * 1024 * 1024 };
const qualities = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];

export function openProfiles() {
  const directory = new URL('../output/', import.meta.url);
  mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(new URL('profiles.sqlite', directory));
  db.exec(`CREATE TABLE IF NOT EXISTS profiles (
    url TEXT PRIMARY KEY, final_url TEXT NOT NULL, lcp TEXT NOT NULL, images TEXT NOT NULL, image_mode TEXT
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS compression_profiles (
    url TEXT NOT NULL, client_id TEXT NOT NULL, webp_quality TEXT NOT NULL,
    format TEXT NOT NULL, level INTEGER NOT NULL,
    PRIMARY KEY (url, client_id, webp_quality)
  )`);
  // 旧プロファイルの LCP は再利用し、画像品質と圧縮方式だけを再選定する。
  if (!db.prepare("SELECT 1 FROM pragma_table_info('profiles') WHERE name = 'image_mode'").get()) {
    db.exec('ALTER TABLE profiles ADD COLUMN image_mode TEXT');
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('compression_profiles') WHERE name = 'selection'").get()) {
    db.exec('ALTER TABLE compression_profiles ADD COLUMN selection TEXT');
  }
  const findCompression = db.prepare(`SELECT format, level FROM compression_profiles
    WHERE url = ? AND client_id = ? AND webp_quality = ? AND selection = 'viewport-size'`);
  const saveCompression = db.prepare(`INSERT INTO compression_profiles
    (url, client_id, webp_quality, format, level, selection) VALUES (?, ?, ?, ?, ?, 'viewport-size')
    ON CONFLICT(url, client_id, webp_quality) DO UPDATE SET
      format = excluded.format, level = excluded.level, selection = excluded.selection
    WHERE compression_profiles.selection IS NOT 'viewport-size'`);
  const find = db.prepare('SELECT lcp, images, image_mode FROM profiles WHERE url = ?');
  const save = db.prepare(`INSERT INTO profiles (url, final_url, lcp, images, image_mode)
    VALUES (?, ?, ?, ?, 'viewport')
    ON CONFLICT(url) DO UPDATE SET final_url = excluded.final_url,
      lcp = excluded.lcp, images = excluded.images, image_mode = excluded.image_mode`);
  return {
    findCompression(url, clientId, quality) {
      return findCompression.get(url, clientId, quality);
    },
    saveCompression(url, clientId, quality, { format, level }) {
      saveCompression.run(url, clientId, quality, format, level);
    },
    find(url) {
      const row = find.get(url);
      if (!row) return;
      return {
        lcp: JSON.parse(row.lcp),
        images: row.image_mode === 'viewport' ? JSON.parse(row.images) : undefined,
      };
    },
    save(url, finalUrl, lcp, images) {
      save.run(url, finalUrl, JSON.stringify(lcp), JSON.stringify(images));
    },
    close: () => db.close(),
  };
}

async function rgb(body, background) {
  const { data, info } = await sharp(body, options).autoOrient().flatten({ background })
    .toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

function encode(body, quality) {
  return sharp(body, options).autoOrient().webp({ quality }).toBuffer();
}

async function measureGroup(group, pool, signal) {
  const references = [];
  for (const { body } of group) {
    const { width, height, hasAlpha, pages } = await sharp(body, options).metadata();
    if (pages > 1 || Math.min(width, height) < MIN_SIDE) return { quality: null };
    const backgrounds = hasAlpha ? ['white', 'black'] : ['white'];
    const originals = await Promise.all(backgrounds.map((color) => rgb(body, color)));
    references.push({ body, backgrounds, originals });
  }
  for (const quality of qualities) {
    signal.throwIfAborted();
    const encoded = [];
    let score = Infinity;
    for (const { body, backgrounds, originals } of references) {
      const webp = await encode(body, quality);
      for (const [index, color] of backgrounds.entries()) {
        const decoded = await rgb(webp, color);
        score = Math.min(score, await pool.score(originals[index], decoded));
      }
      if (!Number.isFinite(score) || score < 70) break;
      encoded.push(webp);
    }
    if (encoded.length === group.length) {
      for (const [index, sample] of group.entries()) sample.measured = { quality, webp: encoded[index] };
      return { quality, score };
    }
  }
  return { quality: null };
}

async function readImage(page, url, responses, signal) {
  if (/^(data|blob):/i.test(url)) {
    const dataUrl = url.startsWith('data:') ? url : await page.evaluate(async (source) => {
      const blob = await (await fetch(source)).blob();
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
      });
    }, url);
    const comma = dataUrl.indexOf(',');
    const header = dataUrl.slice(5, comma);
    const type = header.split(';')[0].toLowerCase();
    const data = dataUrl.slice(comma + 1);
    const body = /;base64$/i.test(header) ? Buffer.from(data, 'base64') : Buffer.from(decodeURIComponent(data));
    return { type, body };
  }

  const target = new URL(url);
  target.hash = '';
  const response = responses.get(target.href);
  if (response) {
    const type = response.headers()['content-type']?.split(';')[0].toLowerCase();
    const body = await response.buffer().catch(() => null);
    if (body && type?.startsWith('image/')) return { type, body };
  }
  return getAsset(target, AbortSignal.any([signal, AbortSignal.timeout(20_000)]));
}

function qualityFor(paths, profiles) {
  const values = paths.map((path) => profiles[path]?.quality);
  return values.some((quality) => quality == null) ? null : Math.max(...values);
}

async function cropImage(body, crop, width, height) {
  const { rasterWidth, rasterHeight, extract } = crop;
  const image = sharp(body, options).autoOrient();
  if (rasterWidth !== width || rasterHeight !== height) {
    image.resize(rasterWidth, rasterHeight, { fit: 'fill' });
  }
  return image.extract(extract).png().toBuffer();
}

export async function prepareImages(page, targets, responses, saved, signal, timings) {
  const images = new Map();
  const placements = new Map();
  const assets = new Map();
  const profiles = {};
  const samples = [];
  const qualities = [];
  const details = [];
  let failed = false;

  function onError(error) {
    signal.throwIfAborted();
    failed = true;
    console.warn('画像の処理に失敗しました。', error.message);
  }

  // 同じ URL は一度だけ取得し、異なる切り出し範囲には別々のリソース ID を使う。
  const sources = Map.groupBy(targets, target => target.url);
  const reads = Array.from(sources, async ([url, uses]) => {
    try {
      const source = await readImage(page, url, responses, signal);
      if (!source.type.startsWith('image/') || source.body.length > maxBytes) return;
      const metadata = await sharp(source.body, options).metadata();
      return { url, uses, source, metadata };
    } catch (error) {
      onError(error);
    }
  });
  for (const item of await Promise.all(reads)) {
    if (!item) continue;
    const { url, uses, source, metadata } = item;
    const { width, height } = metadata.autoOrient;
    const variants = new Map();
    for (const { path, layout } of uses) {
      signal.throwIfAborted();
      let crop = layout && metadata.format !== 'svg' && (metadata.pages ?? 1) === 1
        ? imageCrop(layout, width, height) : undefined;
      let key = crop ? JSON.stringify([crop.rasterWidth, crop.rasterHeight, crop.extract]) : 'full';
      let sample = variants.get(key);
      let asset = source;
      if (!sample && crop) {
        try {
          const body = await cropImage(source.body, crop, width, height);
          asset = { type: 'image/png', body };
        } catch (error) {
          onError(error);
          crop = undefined;
          key = 'full';
          sample = variants.get(key);
        }
      }
      if (!sample) {
        sample = { ...asset, id: String(samples.length), paths: new Set() };
        samples.push(sample);
        variants.set(key, sample);
        const detail = { id: sample.id, width, height };
        if (crop) {
          detail.width = crop.extract.width;
          detail.height = crop.extract.height;
          detail.crop = crop.extract;
          detail.rasterWidth = crop.rasterWidth;
          detail.rasterHeight = crop.rasterHeight;
        }
        details.push(detail);
      }
      sample.paths.add(path);
      if (!crop) {
        images.set(url, sample.id);
      } else {
        const placement = placements.get(layout.nodeId) ?? {};
        placement[layout.background ? 'background' : 'image'] = { id: sample.id, layout, crop };
        placements.set(layout.nodeId, placement);
      }
    }
  }

  if (!saved && samples.length) {
    const byPath = new Map();
    for (const sample of samples) {
      for (const path of sample.paths) {
        if (!byPath.has(path)) byPath.set(path, []);
        byPath.get(path).push(sample);
      }
    }
    const startedAt = performance.now();
    const pool = createPool({ size: 1 });
    try {
      for (const [path, group] of byPath) {
        profiles[path] = await measureGroup(group, pool, signal);
      }
    } catch (error) {
      onError(error);
    } finally {
      await pool.close();
    }
    timings.webpMeasurementMs = performance.now() - startedAt;
  }

  for (const sample of samples) {
    signal.throwIfAborted();
    const { id, body, type, measured } = sample;
    let quality = qualityFor([...sample.paths], saved ?? profiles);
    let asset = { body, type };
    if (quality) {
      try {
        const webp = measured?.quality === quality ? measured.webp : await encode(body, quality);
        asset = { type: 'image/webp', body: webp };
      } catch (error) {
        onError(error);
        quality = null;
      }
    }
    assets.set(id, asset);
    qualities.push(quality);
  }
  return { images, placements, assets, profiles, qualities, details, measured: !failed };
}
