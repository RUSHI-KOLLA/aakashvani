const { chromium }=require('playwright');
const http=require('node:http');
const assert = require('node:assert/strict');
const calls=[];
const server=http.createServer(async(req,res)=>{
  let message='';
  for await (const data of req) message+=data;
  const body=JSON.parse(message||'{}');
  calls.push({url:req.url,text:body.text||'',hasFakeKey:body.sarvam_api_key==='fake-audit-key'});
  res.setHeader('content-type','application/json');
  if(req.url.endsWith('/local')){res.statusCode=503;res.end('{}');}
  else if(req.url.endsWith('/translate')) res.end(JSON.stringify({translated_text:'Mock translation of '+body.text}));
  else res.end(JSON.stringify({audio_base64:'AAAA',duration_seconds:2,mode:'piper'}));
});
(async()=>{
await new Promise(done=>server.listen(0,'127.0.0.1',done));
const engine='http://127.0.0.1:'+server.address().port;
const dir=process.cwd()+'/extension/src';
const c=await chromium.launchPersistentContext('',{headless:false,args:['--disable-extensions-except='+dir,'--load-extension='+dir,'--disable-features=TranslationAPI,OnDeviceTranslation']});
try{
const sw=c.serviceWorkers()[0]||await c.waitForEvent('serviceworker');
await sw.evaluate(engineUrl=>chrome.storage.local.set({engineUrl,apiKey:'fake-audit-key',mode:'off',ttsBackend:'piper',language:'te-IN',cloudFallback:false,asrFallback:false,persistentCache:false,cacheWindow:0,maxCacheEntries:7}),engine);
const page=await c.newPage();
await page.route('**/*',r=>r.fulfill({contentType:'text/html',body:'<div class="html5-video-player"><video></video><div id="cap" class="ytp-caption-segment"></div><div id="other"></div></div>'}));
await page.goto('https://www.youtube.com/watch?v=firstVideo1');
await page.waitForTimeout(750);
assert.deepEqual(calls, [], 'Off must not invoke the backend');
const evaluate=async fn=>sw.evaluate(async source=>{
  const [tab]=await chrome.tabs.query({url:'https://www.youtube.com/*'});
  const [result]=await chrome.scripting.executeScript({target:{tabId:tab.id},func:async kind=>{
    const a=window.__aakashvani;
    await a._timelineReady;
    await a._initPromise;
    if (kind==='cache'){
      const ret=await a.processLine({id:'audit',text:'Synthetic phrase for privacy test'},a._generation).catch(()=>null);
      a._timeline.record('Synthetic phrase for privacy test',4,8,'dom');
      await a.persistTimeline();
      return {mode:a.settings.mode,cache:a.settings.persistentCache,cacheWindow:a.scheduler.cacheWindowS,max:a._cacheMax,synthesis:!!ret};
    }
    if(kind==='notice'){
      const seen=[];
      const ingest=a.ingestCaption;
      a.ingestCaption=cap=>seen.push(cap.text);
      const cap=document.getElementById('cap');
      cap.innerHTML='<span>English (auto-generated)</span><span>Click ⚙ for settings</span>';
      await new Promise(r=>setTimeout(r,500));
      cap.textContent='English (auto-generated) Click for settings The meeting starts now.';
      await new Promise(r=>setTimeout(r,500));
      cap.textContent='';
      a.ingestCaption=ingest;
      return seen;
    }
    if(kind==='transition'){
      const d=document;
      a._warmPipeline=()=>{};
      a.transcriptController.onSpeculativeTranslate=null;
      a.enqueue=t=>(window.__auditHeard??=[]).push(t.text);
      d.getElementById('cap').textContent='Dialogue that belongs to the first video only.';
      await new Promise(r=>setTimeout(r,550));
      d.dispatchEvent(new Event('yt-navigate-start'));
      history.pushState({},'', '/watch?v=secondClip2');
      d.dispatchEvent(new Event('yt-navigate-finish'));
      await a._timelineReady;
      window.__auditHeard=[];
      d.getElementById('other').textContent='A player update with old captions still visible';
      await new Promise(r=>setTimeout(r,1000));
      return {key:a._timeline.videoKey,queued:window.__auditHeard,cues:a._timeline.cues.map(c=>c.text)};
    }
    if(kind==='replay'){
      a.enqueue=cap=>{window.__auditHeard.push(cap.text);const seg=a.scheduler._makeSegment(cap,'AAAA',2);a.scheduler.segments.push(seg);};
      a.scheduler._createAudio=()=>({duration:2,pause(){},play:async()=>{}});
      a._timeline.replay=[{start:4,end:7,text:'One future cue.'}];
      window.__auditHeard=[];
      a._timelineEnqueued.clear();
      a._timelinePump();
      return window.__auditHeard;
    }
    if(kind==='audio'){
      const s=a.scheduler;
      const v=s.video={currentTime:12.0, volume:0.7,paused:false,muted:true};
      s._lastVideoTime=12;
      s._createAudio=()=>({duration:1,play:async()=>{},pause:()=>{},currentTime:0,muted:false});
      const seg=s._makeSegment({id:'last',startTime:12.3,endTime:13.3,source:'timeline',text:'The last sentence.'},'AAAA',1);
      s.segments=[seg];s.currentIndex=0;s._playSegment(0);
      const test={sourceMuted:v.muted,dubMuted:seg.audio.muted,volumeDuring:v.volume};
      v.muted=false;
      s.syncVolume();
      test.dubVolume=seg.audio.volume;
      test.unmutedVolume=v.volume;
      await Promise.resolve();seg.audio.currentTime=1;v.currentTime+=1;
      s.tick();
      s.stopTickMonitor();
      test.volumeInGap=v.volume;
      s.clear();
      return {...test, state:seg.state,volumeAfter:v.volume};
    }
    return {lang:a.settings.language,queue:window.__auditHeard,scheduled:a.scheduler.segments.map(s=>[s.caption.text,s.state]),replayOwnsAt4s:a._timeline.replay.some(c=>c.start<=4&&c.end>4)};
  },args:[source]});
  return result.result;
},fn);
await sw.evaluate(()=>chrome.storage.local.set({mode:'auto'}));
await page.waitForTimeout(150);
assert.deepEqual(await evaluate('cache'), {cache:false,cacheWindow:0,max:7,mode:'auto',synthesis:false});
const translateCalls = calls.filter(r => r.url.includes('/translate'));
assert.ok(translateCalls.length > 0 && translateCalls.every(r => r.url === '/api/v1/translate/local' && !r.hasFakeKey) && calls.every(r => !r.hasFakeKey));
assert.deepEqual(await page.evaluate(async () => (await indexedDB.databases()).map(d => d.name)), []);
assert.equal(await sw.evaluate(async () => (await chrome.storage.local.getKeys()).some(k=>k.startsWith('avReplay3:'))), false);
assert.deepEqual(await evaluate('notice'), ['The meeting starts now.']);
assert.deepEqual(await evaluate('transition'), {key:'yt:secondClip2',queued:[],cues:[]});
assert.deepEqual(await evaluate('replay'), ['One future cue.']);
await sw.evaluate(()=>chrome.storage.local.set({language:'hi-IN'}));
await page.waitForTimeout(900);
const change = await evaluate('after');
assert.equal(change.lang,'hi-IN');
assert.deepEqual(change.scheduled.map(row => row[1]), ['discarded','ready']);
const audio = await evaluate('audio');
assert.equal(audio.dubMuted,true);
assert.equal(audio.dubVolume,0.7);
assert.equal(audio.unmutedVolume,0,'source silent during dub');
assert.equal(audio.volumeInGap,0,'source stays silent between phrases');
assert.equal(audio.state,'completed');
assert.equal(audio.volumeAfter,0.7);
const popup = await c.newPage();
await sw.evaluate(()=>chrome.storage.local.set({'avReplay3:yt:old':{cues:[]}}));
await popup.goto(new URL('popup.html',sw.url()).href);
await popup.click('#clear-history');
await popup.getByText('Extension replay history cleared').waitFor({timeout:4000});
assert.equal(await sw.evaluate(async () => (await chrome.storage.local.getKeys()).some(k=>k.startsWith('avReplay3:'))), false);
console.log('PASS Chromium provider consent, cache controls, replay deletion, language switch and volume');
}finally{await c.close();server.close()}
})().catch(e=>{console.error(e);process.exitCode=1;server.close()});
