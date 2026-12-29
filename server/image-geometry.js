// computed style の長さを、描画領域または余白に対する CSS ピクセルに変換する。
function length(value, basis) {
  if (value === '0') return 0;
  if (/^-?[\d.]+px$/.test(value)) return parseFloat(value);
  if (/^-?[\d.]+%$/.test(value)) return basis * parseFloat(value) / 100;
  return NaN;
}

function drawingSize(layout, width, height, naturalWidth, naturalHeight) {
  const { size, background } = layout;
  if (size === 'fill') return [width, height];
  if (size === 'none') return [naturalWidth, naturalHeight];
  if (['contain', 'cover', 'scale-down'].includes(size)) {
    const x = width / naturalWidth;
    const y = height / naturalHeight;
    const scale = size === 'cover' ? Math.max(x, y) : Math.min(x, y, size === 'scale-down' ? 1 : Infinity);
    return [naturalWidth * scale, naturalHeight * scale];
  }
  if (!background) return [];
  const [x, y = 'auto'] = size.split(' ');
  if (x === 'auto' && y === 'auto') return [naturalWidth, naturalHeight];
  const w = length(x, width);
  const h = length(y, height);
  if (x === 'auto') return [h * naturalWidth / naturalHeight, h];
  if (y === 'auto') return [w, w * naturalHeight / naturalWidth];
  return [w, h];
}

// 画面上の描画位置を保存し、再生時には切り出した画像だけを元の位置に戻す。
export function imageCrop(layout, sourceWidth, sourceHeight) {
  const { origin, visible, pixelScale, position } = layout;
  const width = origin.right - origin.left;
  const height = origin.bottom - origin.top;
  const [w, h] = drawingSize(layout, width, height,
    layout.naturalWidth || sourceWidth, layout.naturalHeight || sourceHeight);
  const [x, y] = position.split(' ');
  const left = origin.left + length(x, width - w);
  const top = origin.top + length(y, height - h);
  const right = left + w;
  const bottom = top + h;
  if (![left, top, right, bottom, pixelScale].every(Number.isFinite) ||
      pixelScale <= 0 || w <= 0 || h <= 0) return;
  const edges = [left, top, right, bottom].map(value => value * pixelScale);
  const [l, t, r, b] = edges.map(Math.round);
  const rasterWidth = r - l;
  const rasterHeight = b - t;
  // SKP と同様に、拡大や端数のある縮小は元画像に戻す。
  if (rasterWidth > sourceWidth || rasterHeight > sourceHeight ||
      rasterWidth <= 0 || rasterHeight <= 0) return;
  const resize = rasterWidth !== sourceWidth || rasterHeight !== sourceHeight;
  if (resize && edges.some(value => Math.abs(value - Math.round(value)) > 0.001)) return;

  const clipLeft = Math.max(left, visible.left);
  const clipTop = Math.max(top, visible.top);
  const clipRight = Math.min(right, visible.right);
  const clipBottom = Math.min(bottom, visible.bottom);
  if (clipRight <= clipLeft || clipBottom <= clipTop) return;
  // 補間用に境界の外側を 1 ピクセル残す。
  const x0 = Math.max(0, Math.floor((clipLeft - left) * pixelScale) - 1);
  const y0 = Math.max(0, Math.floor((clipTop - top) * pixelScale) - 1);
  const x1 = Math.min(rasterWidth, Math.ceil((clipRight - left) * pixelScale) + 1);
  const y1 = Math.min(rasterHeight, Math.ceil((clipBottom - top) * pixelScale) + 1);
  if (!resize && x0 === 0 && y0 === 0 && x1 === rasterWidth && y1 === rasterHeight) return;
  const extract = { left: x0, top: y0, width: x1 - x0, height: y1 - y0 };
  return {
    rasterWidth, rasterHeight, extract,
    offsetX: left - origin.left + x0 / pixelScale,
    offsetY: top - origin.top + y0 / pixelScale,
  };
}
