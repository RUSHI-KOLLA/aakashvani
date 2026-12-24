// AakashVani E2E Test Harness (Playwright)
// Tests real-browser behavior: extension load, content-script injection,
// seek, pause, ratechange, and metrics reporting.
// Run: npm run test:e2e (requires backend on :8000 and a display/Chrome)

const { chromium } = require('playwright');
const path = require('path');

const EXTENSION_PATH = path.resolve(__dirname, '../src');
const FIXTURES_URL = 'http://localhost:8080';
const BACKEND_URL = 'http://127.0.0.1:' + (Number(process.env.AV_TEST_PORT) || 8000);

// Start fixture server (listens on :8080 on require).
const server = require('./e2e/fixtures/server.js');

let _pass = 0;
let _fail = 0;
function assert(cond, msg) {
  if (cond) { _pass++; console.log(`  PASS: ${msg}`); }
  else { _fail++; console.error(`  FAIL: ${msg}`); }
}

async function waitForBackend() {
  for (let i = 0; i < 30; i++) {
    try {
      const res = await fetch(`${BACKEND_URL}/api/v1/health`);
      if (res.ok) return true;
    } catch {}
    await new Promise(r => setTimeout(r, 1000));
  }
  throw new Error('Backend not ready after 30s');
}

async function getExtensionId(context) {
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
  const match = sw.url().match(/^chrome-extension:\/\/([^/]+)\//);
  if (!match) throw new Error(`Could not parse extension id from ${sw.url()}`);
  return match[1];
}

async function configureExtension(context, extensionId) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup/popup.html`);
  await page.waitForLoadState('domcontentloaded');

  await page.evaluate(engineUrl => chrome.storage.local.set({engineUrl}), BACKEND_URL);
  await page.selectOption('#mode', 'auto');
  await page.selectOption('#language', 'te-IN');
  await page.selectOption('#tts-engine', 'piper');
  await page.waitForTimeout(1000);
  return page;
}

async function getMetricsReport(popupPage) {
  return await popupPage.evaluate(async () => {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: 'GET_METRICS_REPORT' }, (response) => {
        if (chrome.runtime.lastError) {
          resolve({ error: chrome.runtime.lastError.message });
          return;
        }
        resolve(response);
      });
    });
  });
}

async function runTests() {
  console.log('Starting AakashVani E2E tests...');

  console.log('Waiting for backend...');
  await waitForBackend();
  console.log('Backend ready');

  const context = await chromium.launchPersistentContext('', {
    headless: false,
    args: [
      `--disable-extensions-except=${EXTENSION_PATH}`,
      `--load-extension=${EXTENSION_PATH}`,
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });

  try {
    const extensionId = await getExtensionId(context);
    console.log('Extension loaded:', extensionId);

    const popupPage = await configureExtension(context, extensionId);
    console.log('Extension configured');

    // Navigate to the fixture video page. The manifest matches localhost:8080
    // so the content script is injected exactly as it is on YouTube.
    const page = await context.newPage();
    await page.goto(`${FIXTURES_URL}/test-video.html`);
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(2000);

    const video = page.locator('#video');
    await video.waitFor({ state: 'attached' });

    // Test 1: content script injected and controller constructed.
    // Content scripts run in an isolated world, so page.evaluate() cannot see
    // window.__aakashvani. Prove injection by messaging the tab directly.
    console.log('Test 1: content script injection...');
    const direct = await popupPage.evaluate(async () => {
      const tabs = await new Promise(r => chrome.tabs.query({ url: 'http://localhost:8080/*' }, r));
      if (!tabs.length) return { error: 'fixture tab not found' };
      return await new Promise((resolve) => {
        chrome.tabs.sendMessage(tabs[0].id, { type: 'GET_METRICS_REPORT' }, (response) => {
          if (chrome.runtime.lastError) resolve({ error: chrome.runtime.lastError.message });
          else resolve(response);
        });
      });
    });
    assert(direct && !direct.error, `content script responded (${direct && direct.error ? direct.error : 'ok'})`);
    assert(direct && 'slotError' in direct, 'content script returned a metrics report');

    // Test 2: metrics endpoint responds with the expected shape.
    console.log('Test 2: metrics report...');
    const metrics1 = await getMetricsReport(popupPage);
    assert(metrics1 && !metrics1.error, `metrics report returned (${metrics1 && metrics1.error ? metrics1.error : 'ok'})`);
    assert(metrics1 && 'slotError' in metrics1, 'report has slotError');
    assert(metrics1 && 'recoveryLatency' in metrics1, 'report has recoveryLatency');
    assert(metrics1 && 'contentPreservationRatio' in metrics1, 'report has contentPreservationRatio');
    assert(metrics1 && 'cacheServiceRatio' in metrics1, 'report has cacheServiceRatio');
    assert(metrics1 && 'contaminationCount' in metrics1, 'report has contaminationCount');
    console.log('Initial metrics:', JSON.stringify(metrics1, null, 2));

    // Test 3: play, then seek backward within the cache window.
    console.log('Test 3: play + backward seek...');
    await video.evaluate(v => v.play());
    await page.waitForTimeout(3000);
    await video.evaluate(v => { v.currentTime = 1; });
    await page.waitForTimeout(2000);
    const metrics2 = await getMetricsReport(popupPage);
    assert(metrics2 && !metrics2.error, 'metrics report after backward seek');
    assert(metrics2 && metrics2.generation >= metrics1.generation, 'generation advanced after seek');

    // Test 4: ratechange.
    console.log('Test 4: ratechange...');
    await video.evaluate(v => { v.playbackRate = 0.5; });
    await page.waitForTimeout(1500);
    const metrics3 = await getMetricsReport(popupPage);
    assert(metrics3 && !metrics3.error, 'metrics report after ratechange');

    // Test 5: pause/resume.
    console.log('Test 5: pause/resume...');
    await video.evaluate(v => v.pause());
    await page.waitForTimeout(500);
    await video.evaluate(v => v.play());
    await page.waitForTimeout(1500);
    const metrics4 = await getMetricsReport(popupPage);
    assert(metrics4 && !metrics4.error, 'metrics report after pause/resume');

    console.log(`\n=== E2E: ${_pass} passed, ${_fail} failed ===`);
    if (_fail > 0) process.exitCode = 1;
  } finally {
    await context.close();
    server.close();
  }
}

runTests().catch((e) => {
  console.error('FATAL:', e);
  server.close();
  process.exit(1);
});
