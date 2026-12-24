// Synthetic live source switches red to blue after three seconds. Check real
// decoded pixels, not just scheduler timestamps. Requires FFmpeg and Chromium.
const {chromium} = require('playwright');
const {execFileSync} = require('node:child_process');
const assert = require('node:assert/strict');
const path = require('node:path');

(async () => {
  const fs = require('node:fs');
  const folder = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'av-buffer-'));
  const file = path.join(folder,'seekable.webm');
  let clip;
  try {
    execFileSync('ffmpeg', [
    '-loglevel','error','-f','lavfi','-i','color=red:s=320x180:r=20',
    '-f','lavfi','-i','sine=frequency=440','-t','20',
    '-vf',"drawbox=color=blue:t=fill:enable='gte(t,3)'",
    '-c:v','libvpx','-c:a','libopus','-f','webm',file,
    ]);
    clip = fs.readFileSync(file);
  } finally {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(folder);
  }
  const dir = path.resolve(__dirname,'../../src');
  const ctx = await chromium.launchPersistentContext('', {headless:false,args:[
    '--disable-extensions-except='+dir,'--load-extension='+dir,
    '--autoplay-policy=no-user-gesture-required',
  ]});
  try {
    const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
    const settings = prefs => sw.evaluate(p => chrome.storage.local.set(p),prefs);
    await settings({mode:'edge',syncBuffer:4,persistentCache:false,asrFallback:false});
    const page = await ctx.newPage();
    await page.route('http://localhost:8080/**', r => r.fulfill(r.request().url().endsWith('.webm')
      ? {contentType:'video/webm',body:clip}
      : {contentType:'text/html',body:'<video></video>'}));
    await page.goto('http://localhost:8080/buffer');
    await page.evaluate(async () => {
      const v = document.querySelector('video');
      v.src = URL.createObjectURL(await (await fetch('/sample.webm')).blob());
      v.volume = 0.63;
      return v.play();
    });
    const inspect = () => sw.evaluate(async () => {
      const [tab] = await chrome.tabs.query({url:'http://localhost:8080/*'});
      const [result] = await chrome.scripting.executeScript({target:{tabId:tab.id},func:() => {
        const c = window.__aakashvani;
        const b = c._buffer;
        const rgb = video => {
          if (!video || video.readyState < 2) return null;
          const ctx = document.createElement('canvas').getContext('2d');
          ctx.drawImage(video,0,0,1,1);
          return Array.from(ctx.getImageData(0,0,1,1).data);
        };
        const dub = c.scheduler.segments.find(s => s.state === 'playing');
        return {sourceMix:c.scheduler.video.volume,
          dubVolume:dub && !dub.audio.paused && !dub.audio.muted ? dub.audio.volume : null,
          completed:c.scheduler.segments.some(s => s.state === 'completed'),
          input:rgb(c.video),output:rgb(b?.output),status:b?.status,
          source:c.video.currentTime,shown:c.scheduler.video.currentTime,
          volume:c.video.volume, muted:b?.output.muted, paused:b?.output.paused,
          original:c.scheduler.video === c.video};
      }});
      return result.result;
    });
    const waitFor = async predicate => {
      for (let i=0;i<80;i++) {
        const state = await inspect();
        if (predicate(state)) return state;
        await page.waitForTimeout(100);
      }
      throw new Error(JSON.stringify(await inspect()));
    };
    // A real second audio element at a different frequency from the source.
    const wav = execFileSync('ffmpeg', ['-loglevel','error','-f','lavfi','-i',
      'sine=frequency=880:duration=0.8','-f','wav','pipe:1']).toString('base64');
    const queueDub = () => sw.evaluate(async audio => {
      const [tab] = await chrome.tabs.query({url:'http://localhost:8080/*'});
      await chrome.scripting.executeScript({target:{tabId:tab.id},args:[audio],func:bytes=>{
        const s = window.__aakashvani.scheduler;
        const start = s.video.currentTime;
        s.addSegment({text:'Test dialogue.',id:'dub',startTime:start,endTime:start+1,
          source:'timeline'},bytes,0.8);
        s.tick();
      }});
    },wav);
    const filling = await waitFor(s => s.status === 'filling');
    await queueDub();
    assert.equal(filling.volume,0);
    const playing = await waitFor(s => s.status === 'playing' && s.shown > 0.3);
    assert.equal(playing.sourceMix,0);
    assert.equal(playing.dubVolume,0.63);
    assert.equal((await waitFor(s=>s.completed)).sourceMix,0,'no English between buffered phrases');
    assert.ok(playing.source-playing.shown >= 3.8 && playing.source-playing.shown < 5);
    assert.ok(playing.input[2] > 200 && playing.output[0] > 200);
    await page.evaluate(() => {
      const v = document.querySelector('video');
      v.muted = true;
      v.pause();
    });
    const paused = await waitFor(s => s.paused && s.muted);
    await page.waitForTimeout(450);
    assert.ok(Math.abs((await inspect()).shown-paused.shown) < 0.05);
    await page.evaluate(() => document.querySelector('video').play());
    await waitFor(s => s.shown > paused.shown + 0.25);
    await page.evaluate(() => { document.querySelector('video').currentTime = 12; });
    await waitFor(s => s.status === 'filling' && s.shown >= 11.9);
    const lost = await sw.evaluate(async () => {
      const [tab] = await chrome.tabs.query({url:'http://localhost:8080/*'});
      const [result] = await chrome.scripting.executeScript({target:{tabId:tab.id},func:() => {
        const c = window.__aakashvani;
        const before = c.getMetricsReport().droppedPhrases;
        c.scheduler.segments.push({state:'ready',caption:{text:'Pending'},targetStart:14,
          generation:c._generation,id:'pending',audio:new Audio()});
        c._buffer.fail();
        return c.getMetricsReport().droppedPhrases - before;
      }});
      return result.result;
    });
    assert.equal(lost,1);
    await waitFor(s => s.original);
    await page.evaluate(() => { document.querySelector('video').muted=false; });
    await queueDub();
    const direct = await waitFor(s=>s.dubVolume>0);
    assert.equal(direct.volume,0,'source silent in direct playback');
    assert.equal(direct.dubVolume,0.63);
    assert.equal((await waitFor(s=>s.completed)).volume,0,'no English between direct phrases');
    await settings({originalVolume:12});
    await waitFor(s=>s.volume===0.12);
    await settings({originalVolume:0});
    await waitFor(s=>s.volume===0);
    await settings({mode:'off'});
    const off = await waitFor(s => s.original && s.volume>0);
    assert.equal(off.volume,0.63);
    console.log('PASS delayed frames, source silence, pause/resume, mute, seek reset, fallback drop count and Off cleanup');
  } finally { await ctx.close(); }
})().catch(error => {console.error(error); process.exitCode = 1;});
