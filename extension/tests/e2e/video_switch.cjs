// Run with xvfb-run -a node extension/tests/e2e/video_switch.cjs
// Synthetic YouTube origin. No YouTube or model requests are needed.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');

(async () => {
  const dir = path.resolve(__dirname, '../../src');
  const context = await chromium.launchPersistentContext('', {
    headless: false, args: ['--disable-extensions-except=' + dir, '--load-extension=' + dir],
  });
  try {
    const sw = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    await sw.evaluate(() => chrome.storage.local.set({mode:'edge',persistentCache:true}));
    const page = await context.newPage();
    await page.route('**/*', route => route.fulfill({contentType:'text/html',body:'<video></video>'}));
    await page.goto('https://www.youtube.com/watch?v=firstVideo1');
    const result = await sw.evaluate(async () => {
      const [tab] = await chrome.tabs.query({url:'https://www.youtube.com/*'});
      const [response] = await chrome.scripting.executeScript({target:{tabId:tab.id},func:async () => {
        const c = window.__aakashvani;
        await c._timelineReady;

        c.settings.mode = 'edge';
        const navigate = async id => {
          document.dispatchEvent(new Event('yt-navigate-start'));
          history.pushState({}, '', '/watch?v=' + id);
          document.dispatchEvent(new Event('yt-navigate-finish'));
          await c._timelineReady;
        };
        c._timeline.record('First dialogue', 0, 3);
        await c.persistTimeline();
        let resolve;
        c.processLine = () => new Promise(done => {resolve = done;});
        c.queue.push({id:'slow',text:'Late first dialogue'});
        c.pumpPipeline();
        const late = c.inflight[0];
        const added = [];
        c.scheduler.addSegment = cap => added.push(cap.text);
        const node = document.createElement('span');
        node.className = 'ytp-caption-segment';
        node.textContent = 'This caption belongs only to the first video.';
        document.body.append(node);
        await navigate('secondClip2');
        document.body.append(document.createElement('div'));
        await new Promise(done => setTimeout(done, 1600));
        resolve({audioBase64:'AAAA'});
        await late;
        c.enqueue = cap => added.push(cap.text);
        c._timelinePump();
        const second = {key:c._timeline.videoKey, added:[...added], size:c._timeline.size};
        c._timeline.record('Second dialogue', 0, 3);
        await c.persistTimeline();
        await navigate('firstVideo1');
        c._timelinePump();
        return {second, added};
      }});
      return response.result;
    });
    assert.deepEqual(result, {second:{key:'yt:secondClip2',added:[],size:0},added:['First dialogue']});
    console.log('PASS Chromium A → B → A with delayed synthesis and private replay storage');
  } finally { await context.close(); }
})().catch(error => {console.error(error);process.exitCode = 1;});
