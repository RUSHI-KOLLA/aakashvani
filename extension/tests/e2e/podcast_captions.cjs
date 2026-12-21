const {chromium} = require('playwright');
const {execFileSync} = require('node:child_process');
const http = require('node:http');
const assert = require('node:assert/strict');
const path = require('node:path');


const ttsCalls = [], speakerCalls = [], asrCalls = [], healthCalls = [];

const server = http.createServer(async (req, res) => {
  let body = '';
  for await (const d of req) body += d;
  const j = JSON.parse(body || '{}');
  if (req.url.endsWith('/api/v1/health')) {
    healthCalls.push(j);
    res.end(JSON.stringify({speaker_available: true, second_voices: {'te-IN': 'venkatesh'}}));
  } else if (req.url.endsWith('/api/v1/asr/speaker')) {
    speakerCalls.push(j);
    res.end(JSON.stringify({ok: true, embedding: new Array(256).fill(0).map((_,i) => i === (speakerCalls.length === 1 ? 0 : 1) ? 1 : 0)}));
  } else if (req.url.endsWith('/api/v1/asr') || req.url.includes('transcribe')) {
    asrCalls.push(j);
    res.end(JSON.stringify({text: '', segments: []}));
  } else if (req.url.endsWith('/api/v1/translate/local') || req.url.endsWith('/translate')) {
    res.end(JSON.stringify({translated_text: 'T: ' + (j.text || '')}));
  } else if (req.url.endsWith('/api/v1/tts') || req.url.endsWith('/piper') || req.url.includes('synthesize')) {
    ttsCalls.push({text: j.text, voice_id: j.voice_id || '', language: j.language});
    res.end(JSON.stringify({audio_base64: 'AAAA', duration_seconds: 2}));
  } else { res.end('{}'); }
});

(async () => {
  await new Promise(d => server.listen(0, '127.0.0.1', d));
  const base = 'http://127.0.0.1:' + server.address().port;

  const clip = execFileSync('ffmpeg', ['-loglevel','error','-f','lavfi','-i','color=blue:size=320x180:rate=20',
    '-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-t','18','-c:v','libvpx','-c:a','libopus','-f','webm','pipe:1']);

  const ctx = await chromium.launchPersistentContext('', {
    headless: false,
    args: ['--disable-extensions-except='+path.resolve(__dirname,'../../src'),
      '--load-extension='+path.resolve(__dirname,'../../src'),
      '--autoplay-policy=no-user-gesture-required',
      '--disable-features=TranslationAPI,OnDeviceTranslation'],
  });

  try {
    const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
    await sw.evaluate(u => chrome.storage.local.set({
      engineUrl: u, apiKey: 'fake', mode: 'edge', ttsBackend: 'piper', language: 'te-IN',
      cloudFallback: false, asrFallback: false, persistentCache: false, cacheWindow: 0,
      maxCacheEntries: 7, podcastSpeakers: true
    }), base);

    const page = await ctx.newPage();
    await page.route('https://www.youtube.com/**', r => r.fulfill(r.request().url().endsWith('.webm')
      ? {contentType:'video/webm',body:clip}
      : {contentType:'text/html',body:'<video src="/fixture.webm" autoplay></video>'}));
    await page.goto('https://www.youtube.com/watch?v=captioned01');

    // Keep the controller inside the extension world. Return only the actual
    // assignments and wait for both translations to reach the mock engine.
    const dub = disabled => sw.evaluate(async disabled => {
      const [tab] = await chrome.tabs.query({url:'https://www.youtube.com/*'});
      const [r] = await chrome.scripting.executeScript({
        target:{tabId:tab.id}, args:[disabled], func:async disabled => {
          const c = window.__aakashvani;
          if (!disabled) {
            for (let i=0;i<100 && !(c._speaker?.turns.length>=2 && c._speaker.voice);i++) {
              await new Promise(resolve=>setTimeout(resolve,100));
            }
          }
          const turns = disabled ? [{speakerId:'B'}] : (c._speaker?.turns.slice(0,2) || []);
          for (const [i,turn] of turns.entries()) {
            await c.processLine({id:'fixture-'+i, text:'Same caption for both speakers.',
              startTime:turn.start || 0, endTime:turn.end || 2, duration:2,
              delivery:{speakerId:turn.speakerId},source:'texttrack'},c._generation);
          }
          return turns.map(t=>t.speakerId);
        }
      });
      return r.result;
    },disabled);
    assert.deepEqual(await dub(false),['A','B']);

    assert.equal(asrCalls.length, 0, 'ASR zero');
    assert.ok(speakerCalls.length >= 2, 'speaker endpoint >=2');
    assert.equal(ttsCalls.length, 2, 'exactly two TTS calls');
    assert.equal(ttsCalls[0].voice_id, '', 'first lacks voice_id');
    assert.equal(ttsCalls[1].voice_id, 'venkatesh', 'second exactly venkatesh');

    await sw.evaluate(() => chrome.storage.local.set({podcastSpeakers: false}));
    await page.waitForTimeout(200);

    ttsCalls.length = 0; speakerCalls.length = 0;
    await dub(true);
    await page.waitForTimeout(2200);

    assert.equal(speakerCalls.length, 0, 'no speaker requests after disable');
    assert.ok(ttsCalls.length === 1 && ttsCalls.every(t => !t.voice_id), 'no distinct voice after disable');

    console.log('PASS podcast_captions');
  } finally {
    await ctx.close();
    server.close();
  }
})().catch(e => { console.error(e); process.exitCode = 1; server.close(); });
