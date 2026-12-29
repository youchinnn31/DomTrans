import { randomUUID } from 'node:crypto';
import puppeteer, { KnownDevices } from 'puppeteer-core';

export async function launchBrave(executablePath, proxyArgs) {
  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: ['--enable-gpu-benchmarking', '--no-sandbox', ...proxyArgs],
  });
  try {
    const settings = await browser.newPage();
    await settings.goto('brave://settings/shields');
    const aggressive = await settings.evaluate(async () => {
      const { sendWithPromise } = await import('chrome://resources/js/cr.js');
      chrome.send('setCosmeticFilteringControlType', ['block']);
      return sendWithPromise('isFirstPartyCosmeticFilteringEnabled');
    });
    if (aggressive !== true) throw new Error('Brave Shields を Aggressive に設定できませんでした。');
    await settings.close();
    return browser;
  } catch (error) {
    await browser.close();
    throw error;
  }
}

export function getXPath(element) {
  const parts = [];
  for (let current = element; current; current = current.parentElement) {
    let index = 1;
    for (let sibling = current.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
      if (sibling.localName === current.localName) index++;
    }
    parts.unshift(current.localName + '[' + index + ']');
  }
  return '/' + parts.join('/');
}

function observeLcp(id, xpath, getXPath) {
  if (window !== window.top) return;
  let largest = null;
  function collect(entries) {
    for (const entry of entries) {
      const candidate = {
        xpath: entry.element ? getXPath(entry.element) : null,
        size: entry.size,
        startTime: entry.startTime,
      };
      if (!largest || candidate.size > largest.size ||
          (candidate.size === largest.size && candidate.startTime >= largest.startTime)) {
        largest = candidate;
      }
      if (xpath && candidate.xpath === xpath) {
        observer.disconnect();
        void window.notifyDomLcp(id, candidate).catch(() => {});
        break;
      }
    }
  }

  const observer = new PerformanceObserver((list) => collect(list.getEntries()));
  observer.observe({ type: 'largest-contentful-paint', buffered: true });
  window.finishDomLcp = () => {
    collect(observer.takeRecords());
    observer.disconnect();
    return largest;
  };
}

export async function navigate(page, url, xpath, signal) {
  await page.emulate(KnownDevices['Pixel 5']);
  const id = randomUUID();
  const match = Promise.withResolvers();
  let mainResponse;
  function rememberResponse(response) {
    const request = response.request();
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) mainResponse = response;
  }
  if (xpath) {
    page.on('response', rememberResponse);
    await page.exposeFunction('notifyDomLcp', (navigationId, candidate) => {
      if (navigationId === id && candidate?.xpath === xpath && mainResponse &&
          (mainResponse.ok() || mainResponse.status() === 304)) {
        match.resolve({ response: mainResponse, candidate, reason: 'lcp' });
      }
    });
  }
  const script = await page.evaluateOnNewDocument(
    `(${observeLcp})(${JSON.stringify(id)}, ${JSON.stringify(xpath ?? null)}, ${getXPath})`,
  );
  const controller = new AbortController();
  try {
    const startedAt = performance.now();
    const idle = page.goto(url, {
      waitUntil: 'networkidle2', timeout: 0, signal: AbortSignal.any([signal, controller.signal]),
    }).then((response) => ({ response, reason: 'networkidle2' }));
    const result = await Promise.race([idle, match.promise]);
    const { response } = result;
    if (!response || (!response.ok() && response.status() !== 304)) {
      throw new Error('対象ページの取得に失敗しました（HTTP ' + (response?.status() ?? '応答なし') + '）。');
    }
    if (result.reason === 'networkidle2') result.candidate = await page.evaluate(() => window.finishDomLcp());
    return { ...result, startedAt };
  } finally {
    controller.abort();
    page.off('response', rememberResponse);
    await page.removeScriptToEvaluateOnNewDocument(script.identifier).catch(() => {});
  }
}
