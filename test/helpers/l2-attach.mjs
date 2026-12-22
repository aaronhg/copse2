// Run the L2 tests on a Chrome that is ALREADY running, instead of launching one (`npm run test:l2:attach`):
//   COPSE_L2_BROWSER_URL=http://127.0.0.1:9222   (the default)
// puppeteer.launch() is replaced by a connection that only owns the tabs it opened. Whatever a test does — close the
// browser, kill its process — reaches those tabs and nothing else in that Chrome.
import puppeteer from 'puppeteer-core';

const browserURL = (process.env.COPSE_L2_BROWSER_URL || 'http://127.0.0.1:9222').replace(/\/$/, '');
puppeteer.launch = /** @type {any} */ (async () => {
  const browser = await puppeteer.connect({ browserURL, defaultViewport: null });
  const own = [];
  const closeOwn = async () => {
    for (const id of own.splice(0)) await fetch(`${browserURL}/json/close/${id}`).catch(() => { /* the test closed it already */ });
    try { browser.disconnect(); } catch { /* already disconnected */ }
  };
  return new Proxy(browser, {
    get(target, key) {
      if (key === 'newPage') return async () => { const page = await target.newPage(); const s = await page.createCDPSession(); own.push((await s.send('Target.getTargetInfo')).targetInfo.targetId); await s.detach(); return page; };
      if (key === 'close') return closeOwn;
      if (key === 'process') return () => ({ kill: closeOwn });
      const v = target[key]; return typeof v === 'function' ? v.bind(target) : v;
    },
  });
});
