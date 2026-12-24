// Two-phase probe: pass PROFILE env var. Phase 1 records the timeline; phase 2 must replay exactly.
const { chromium } = require('playwright');
const EXTENSION_PATH = '/home/rushi/aakashvani/extension/src';
const PROFILE = process.env.PROFILE || '/tmp/av-e2e-profile';
const FIXTURES_URL = 'http://localhost:8080';
// Only start our own fixture server if port 8080 is free (an earlier probe may
// still own it); otherwise reuse the running one.
function portFreeCheck() {
  return new Promise((resolve) => {
    const req = require('http').get('http://localhost:8080/test-video.html', (res) => { res.resume(); resolve(false); });
    req.on('error', () => resolve(true));
    req.setTimeout(1500, () => { req.destroy(); resolve(true); });
  });
}
let server = null;

(async () => {
  const portFree = await portFreeCheck();
  if (portFree) server = require('/home/rushi/aakashvani/extension/tests/e2e/fixtures/server.js');
  const context = await chromium.launchPersistentContext(PROFILE, {
    headless: false,
    args: [`--disable-extensions-except=${EXTENSION_PATH}`, `--load-extension=${EXTENSION_PATH}`,
      '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
  });
  try {
    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
    const extensionId = sw.url().match(/^chrome-extension:\/\/([^/]+)\//)[1];

    const popup = await context.newPage();
    await context.addInitScript(() => { window.__avdebug = true; });
    await popup.goto(`chrome-extension://${extensionId}/popup/popup.html`);
    await popup.selectOption('#mode', 'auto');
    await popup.selectOption('#language', 'te-IN');
    await popup.selectOption('#tts-engine', 'piper');
    await popup.waitForTimeout(600);

    async function runPass(label, opts = {}) {
      const logs = [];
      const page = await context.newPage();
      page.on('console', (msg) => { const t = msg.text(); if (t.includes('DBG') || t.includes('timeline') || t.includes('Timeline') || t.includes('AakashVani')) logs.push(`[${label}] ` + t.slice(0, 300)); });
      await page.goto(`${FIXTURES_URL}/test-video.html`);
      const video = page.locator('#video');
      await video.waitFor({ state: 'attached' });
      if (opts.preWait !== false) await page.waitForTimeout(1800); // let the extension attach + load timeline
      await video.evaluate(v => v.play());
      if (opts.seekStorm) {
        // 20 rapid seeks while playing — re-anchor must not drop cues
        const stops = [2, 5, 8, 11, 14, 3, 6, 9, 12, 1, 4, 7, 10, 13, 5, 8, 11, 2, 14, 6];
        for (const stop of stops) {
          await page.evaluate((tt) => { const v = document.querySelector('video'); if (v) v.currentTime = tt; }, stop);
          await page.waitForTimeout(120);
        }
        await video.evaluate(() => { const v = document.querySelector('video'); v.currentTime = 0; v.play(); });
      }
      await page.waitForTimeout(17000);
      const vstate = await page.evaluate(() => ({ t: document.querySelector('video').currentTime, paused: document.querySelector('video').paused, ended: document.querySelector('video').ended }));
      console.log(`video state [${label}]:`, JSON.stringify(vstate));
      const metrics = await popup.evaluate(async () => new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: 'GET_METRICS_REPORT' }, (resp) => resolve(resp));
      }));
      console.log(`=== scheduler [${label}] ===`);
      console.log(JSON.stringify(metrics && { scheduler: metrics.scheduler, timeline: metrics.timeline }, null, 2));
      console.log(`=== markers [${label}] ===`);
      for (const l of logs) console.log('LOG|', l);
      await page.close();
      return metrics;
    }

    // Pass 1: record the timeline (fresh video state). Persist happens on page close.
    await runPass('pass1-record', { preWait: false });
    await popup.waitForTimeout(2500); // let debounced persist land
    // Pass 2: same URL in a NEW page load — timeline must load from IndexedDB (replay mode).
    await runPass('pass2-replay');
    // Pass 3: replay + 20-seek storm — re-anchor must hold, drops counted honestly.
    await runPass('pass3-seekstorm', { seekStorm: true });
    await context.close();
    if (server) server.close();
    process.exit(0);
  } catch (e) {
    console.error('FATAL', e);
    await context.close(); if (server) server.close(); process.exit(1);
  }
})();
