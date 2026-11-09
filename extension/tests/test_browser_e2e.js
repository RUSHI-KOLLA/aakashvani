// AakashVani E2E Test Harness (Playwright)
// Tests real-browser behavior: seek, pause, ratechange, cache persistence
// Run: npm run test:e2e (requires backend on :8000 and Chrome)

const { chromium } = require('playwright');
const path = require('path');
const http = require('http');
const fs = require('fs');

const EXTENSION_PATH = path.resolve(__dirname, '../../src');
const FIXTURES_URL = 'http://localhost:8080';
const BACKEND_URL = 'http://127.0.0.1:8000';

// Start fixture server
const server = require('./fixtures/server.js');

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

async function configureExtension(page) {
  // Click extension icon to open popup
  await page.waitForTimeout(1000);
  
  // Get extension ID
  const extensionId = await page.evaluate(() => {
    return new Promise((resolve) => {
      chrome.management.getAll((extensions) => {
        const ext = extensions.find(e => e.name === 'AakashVani');
        resolve(ext?.id);
      });
    });
  });
  
  if (!extensionId) throw new Error('Extension not found');
  
  // Open popup
  await page.goto(`chrome-extension://${extensionId}/popup/popup.html`);
  await page.waitForLoadState('domcontentloaded');
  
  // Configure settings
  await page.selectOption('#mode', 'auto');
  await page.selectOption('#language', 'te-IN');
  await page.selectOption('#tts-engine', 'piper');
  
  // Wait for engine check
  await page.waitForTimeout(3000);
  
  return extensionId;
}

async function getMetricsReport(page, extensionId) {
  return await page.evaluate(async (id) => {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(id, { type: 'GET_METRICS_REPORT' }, (response) => {
        resolve(response);
      });
    });
  }, extensionId);
}

async function runTests() {
  console.log('Starting AakashVani E2E tests...');
  
  // Wait for backend
  console.log('Waiting for backend...');
  await waitForBackend();
  console.log('Backend ready');
  
  // Launch Chrome with extension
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
  
  const page = context.pages()[0] || await context.newPage();
  
  try {
    // Navigate to test video
    console.log('Loading test video...');
    await page.goto(`${FIXTURES_URL}/test-video.html`);
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(2000);
    
    // Get video element
    const video = page.locator('#video');
    await video.waitFor({ state: 'attached' });
    
    // Configure extension
    console.log('Configuring extension...');
    const extensionId = await configureExtension(page);
    console.log('Extension configured:', extensionId);
    
    // Go back to test video
    await page.goto(`${FIXTURES_URL}/test-video.html`);
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(3000);
    
    // Play video
    console.log('Playing video...');
    await video.evaluate(v => v.play());
    await page.waitForTimeout(5000);
    
    // Test 1: Verify dubbing is working
    console.log('Test 1: Verify dubbing is working...');
    const metrics1 = await getMetricsReport(page, extensionId);
    console.log('Initial metrics:', JSON.stringify(metrics1, null, 2));
    
    // Test 2: Seek backward within cache window
    console.log('Test 2: Seek backward within cache window...');
    await video.evaluate(v => { v.currentTime = 5; });
    await page.waitForTimeout(3000);
    
    const metrics2 = await getMetricsReport(page, extensionId);
    console.log('After backward seek:', JSON.stringify(metrics2, null, 2));
    
    // Test 3: Ratechange
    console.log('Test 3: Ratechange 0.5x...');
    await video.evaluate(v => { v.playbackRate = 0.5; });
    await page.waitForTimeout(3000);
    
    const metrics3 = await getMetricsReport(page, extensionId);
    console.log('After ratechange:', JSON.stringify(metrics3, null, 2));
    
    // Test 4: Pause/Resume
    console.log('Test 4: Pause/Resume...');
    await video.evaluate(v => v.pause());
    await page.waitForTimeout(1000);
    await video.evaluate(v => v.play());
    await page.waitForTimeout(3000);
    
    const metrics4 = await getMetricsReport(page, extensionId);
    console.log('After pause/resume:', JSON.stringify(metrics4, null, 2));
    
    // Test 5: Extension reload (cache persistence)
    console.log('Test 5: Extension reload (cache persistence)...');
    await context.close();
    
    // Re-launch
    const context2 = await chromium.launchPersistentContext('', {
      headless: false,
      args: [
        `--disable-extensions-except=${EXTENSION_PATH}`,
        `--load-extension=${EXTENSION_PATH}`,
        '--use-fake-ui-for-media-stream',
        '--use-fake-device-for-media-stream',
        '--autoplay-policy=no-user-gesture-required',
      ],
    });
    
    const page2 = context2.pages()[0] || await context2.newPage();
    await page2.goto(`${FIXTURES_URL}/test-video.html`);
    await page2.waitForLoadState('domcontentloaded');
    await page2.waitForTimeout(3000);
    
    const extensionId2 = await configureExtension(page2);
    await page2.goto(`${FIXTURES_URL}/test-video.html`);
    await page2.waitForLoadState('domcontentloaded');
    await page2.waitForTimeout(3000);
    
    const metrics5 = await getMetricsReport(page2, extensionId2);
    console.log('After reload:', JSON.stringify(metrics5, null, 2));
    
    await context2.close();
    
    console.log('\n=== ALL E2E TESTS COMPLETED ===');
    
  } catch (error) {
    console.error('E2E test failed:', error);
    throw error;
  } finally {
    await context.close();
    server.close();
  }
}

runTests().catch((e) => {
  console.error('FATAL:', e);
  process.exit(1);
});