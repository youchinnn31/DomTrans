import { getXPath } from './navigation.js';

// rrweb のミラーを使い、ブラウザ内で表示範囲に絞ってから Node に渡す。
function snapshot(getXPath) {
  const start = performance.now();
  const { createMirror, snapshot: serialize } = globalThis.rrwebSnapshot;
  const mirror = createMirror();
  const node = serialize(document, { mirror, inlineStylesheet: true });
  if (!node) throw new Error('DOM のスナップショットを取得できませんでした。');
  const view = visualViewport;
  const images = [];
  const range = document.createRange();

  function addImage(url, element, layout) {
    images.push({ url, path: getXPath(element), layout });
  }

  // getClientRects と visualViewport は同じ CSS ピクセル座標系を使う。
  function imageLayout(node, element, style, clip, background) {
    if (background && (style.backgroundRepeat !== 'no-repeat' ||
        style.backgroundAttachment !== 'scroll' ||
        element === document.body || element === document.documentElement)) return;
    if (style.filter !== 'none' || style.clipPath !== 'none' || style.maskImage !== 'none' ||
        style.imageRendering !== 'auto' || element.getClientRects().length !== 1) return;
    for (let parent = element; parent; parent = parent.parentElement) {
      const computed = getComputedStyle(parent);
      if (computed.transform !== 'none' || computed.rotate !== 'none' ||
          computed.scale !== 'none' || computed.perspective !== 'none' ||
          computed.zoom !== '1') return;
    }

    const rect = element.getBoundingClientRect();
    const box = (type) => {
      const inset = (side) => {
        if (type === 'border-box') return 0;
        return parseFloat(style['border' + side + 'Width']) +
          (type === 'content-box' ? parseFloat(style['padding' + side]) : 0);
      };
      return {
        left: rect.left + inset('Left'), top: rect.top + inset('Top'),
        right: rect.right - inset('Right'), bottom: rect.bottom - inset('Bottom'),
      };
    };
    const origin = box(background ? style.backgroundOrigin : 'content-box');
    const bounds = box(background ? style.backgroundClip : 'content-box');
    const visible = {
      left: Math.max(bounds.left, clip.left), top: Math.max(bounds.top, clip.top),
      right: Math.min(bounds.right, clip.right), bottom: Math.min(bounds.bottom, clip.bottom),
    };
    return {
      nodeId: node.id, background, origin, visible, pixelScale: devicePixelRatio * view.scale,
      size: background ? style.backgroundSize : style.objectFit,
      position: background ? style.backgroundPosition : style.objectPosition,
      naturalWidth: element.naturalWidth, naturalHeight: element.naturalHeight,
      width: style.width, height: style.height,
    };
  }

  const viewport = {
    left: view.offsetLeft, top: view.offsetTop,
    right: view.offsetLeft + view.width, bottom: view.offsetTop + view.height,
  };

  function intersects(rect, clip) {
    return rect.width > 0 && rect.height > 0 &&
      rect.right > clip.left && rect.bottom > clip.top &&
      rect.left < clip.right && rect.top < clip.bottom;
  }

  function childClip(element, style, clip) {
    const clipX = style.overflowX !== 'visible';
    const clipY = style.overflowY !== 'visible';
    if ((!clipX && !clipY) || element === document.documentElement || element === document.body) return clip;
    const rect = element.getBoundingClientRect();
    return {
      left: clipX ? Math.max(clip.left, rect.left) : clip.left,
      top: clipY ? Math.max(clip.top, rect.top) : clip.top,
      right: clipX ? Math.min(clip.right, rect.right) : clip.right,
      bottom: clipY ? Math.min(clip.bottom, rect.bottom) : clip.bottom,
    };
  }

  function visibleText(node, text, clip) {
    range.selectNodeContents(text);
    const lines = Array.from(range.getClientRects());
    if (!lines.some((rect) => intersects(rect, clip))) return false;
    if (lines.every((rect) => rect.bottom <= clip.bottom && rect.top >= clip.top)) return true;
    // 長いテキストのうち、上下の境界にかかる行までを残す。
    function boundary(edge, offset) {
      let low = 0;
      let high = text.length;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        range.setStart(text, middle);
        range.setEnd(text, middle + 1);
        if (range.getBoundingClientRect()[edge] <= offset) low = middle + 1;
        else high = middle;
      }
      return low;
    }
    const start = boundary('bottom', clip.top);
    const end = boundary('top', clip.bottom);
    node.textContent = node.textContent.slice(start, end);
    return end > start;
  }

  function collectImages(style, element, node, clip) {
    for (const property of ['backgroundImage', 'borderImageSource', 'listStyleImage', 'maskImage', 'content']) {
      const value = style[property];
      for (const match of value.matchAll(/url\("((?:[^"\\]|\\.)*)"\)/g)) {
        const url = match[1].replace(/\\(.)/g, '$1');
        if (!url || url.startsWith('#')) continue;
        const singleBackground = node && property === 'backgroundImage' && match[0] === value;
        const layout = singleBackground ? imageLayout(node, element, style, clip, true) : undefined;
        addImage(new URL(url, document.baseURI).href, element, layout);
      }
    }
  }

  function keep(node, clip) {
    const element = mirror.getNode(node.id);
    if (!element) return false;
    if (node.tagName === 'style' || node.tagName === 'head') return true;
    if (element.nodeType === Node.TEXT_NODE) {
      return getComputedStyle(element.parentElement).visibility === 'visible' && visibleText(node, element, clip);
    }
    if (element.nodeType === Node.DOCUMENT_NODE) {
      node.childNodes = node.childNodes.filter((child) => keep(child, viewport));
      return true;
    }
    if (element.nodeType !== Node.ELEMENT_NODE) return node.type === 1;
    if (node.tagName === 'source' || node.tagName === 'script') return false;
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.opacity === '0' || style.contentVisibility === 'hidden') return false;
    if (style.position === 'fixed') clip = viewport;
    const children = childClip(element, style, clip);
    node.childNodes = (node.childNodes ?? []).filter((child) => keep(child, children));
    const visible = style.visibility === 'visible' &&
      Array.from(element.getClientRects()).some((rect) => intersects(rect, clip));
    if (!visible && !node.childNodes.length && !['html', 'body'].includes(node.tagName)) return false;
    if (visible) {
      collectImages(style, element, node, clip);
      for (const pseudo of ['::before', '::after']) {
        const generated = getComputedStyle(element, pseudo);
        if (generated.content !== 'none') collectImages(generated, element);
      }
      const src = element.currentSrc || element.src;
      if (node.tagName === 'img' || (node.tagName === 'input' && element.type === 'image')) {
        delete node.attributes.srcset;
        delete node.attributes.sizes;
        delete node.attributes.loading;
        if (src) {
          const layout = node.tagName === 'img' && element.naturalWidth
            ? imageLayout(node, element, style, clip, false) : undefined;
          addImage(src, element, layout);
          node.attributes.src = src;
        }
      }
      if (node.tagName === 'video' && element.poster) addImage(element.poster, element);
      if (node.tagName === 'image' && element.href?.baseVal) {
        addImage(new URL(element.href.baseVal, document.baseURI).href, element);
      }
    }
    return true;
  }
  keep(node, viewport);
  const timestamp = Date.now();
  const events = [
    {
      type: 4, timestamp,
      data: { href: location.href, width: Math.round(view.width), height: Math.round(view.height) },
    },
    {
      type: 2, timestamp,
      data: { node, initialOffset: { left: scrollX, top: scrollY } },
    },
  ];
  return {
    events, base: document.baseURI, elapsed: performance.now() - start,
    images,
  };
}

export async function captureViewport(page, serializer) {
  return page.evaluate(`(() => {
    const module = undefined, exports = undefined, define = undefined;
    ${serializer}
    return (${snapshot})(${getXPath});
  })()`);
}
