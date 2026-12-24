// Launched by scripts/benchmark-podcast.py in a temporary Chromium profile.
const {chromium}=require('playwright');
const path=require('node:path');
const dir=path.resolve(__dirname,'../../src');
const enabled=process.argv[2]==='enabled';
(async()=>{
  const ctx=await chromium.launchPersistentContext('',{headless:false,args:[
    '--autoplay-policy=no-user-gesture-required','--disable-features=TranslationAPI,OnDeviceTranslation',
    ...(enabled?['--disable-extensions-except='+dir,'--load-extension='+dir]:['--disable-extensions'])
  ]});
  try {
    const sw=enabled && (ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker'));
    if(sw) await sw.evaluate(engineUrl=>chrome.storage.local.set({engineUrl,mode:'edge',
      ttsBackend:'piper',language:'te-IN',syncBuffer:8,asrFallback:true,
      podcastSpeakers:true,persistentCache:false}),process.env.AV_ENGINE);
    const page=await ctx.newPage();
    page.on('pageerror',error=>console.error(error.message));
    await page.route('http://localhost:8080/**',route=>route.fulfill(
      route.request().url().endsWith('.webm') ? {path:process.env.AV_CLIP,contentType:'video/webm'} :
      {contentType:'text/html',body:'<video autoplay src="/news.webm"></video>'}));
    await page.goto('http://localhost:8080/podcast');
    const until=Date.now()+Number(process.env.AV_SECONDS)*1000;
    const seen=new Set();
    while(Date.now()<until) {
      await page.waitForTimeout(Math.min(10000,Math.max(1,until-Date.now())));
      if (!sw) continue;
      const report=await sw.evaluate(async()=>{
        const [tab]=await chrome.tabs.query({url:'http://localhost:8080/*'});
        const [r]=await chrome.scripting.executeScript({target:{tabId:tab.id},func:()=>{
          const c=window.__aakashvani;
          const stats=c.getMetricsReport();
          return {source:c.video.currentTime,delay:stats.videoBuffer?.delaySeconds,
            speakers:stats.speakerCount,speakerDrops:stats.speakerWindowsDropped,provider:stats.translationProvider,drops:stats.droppedPhrases,
            cues:c.scheduler.segments.filter(s=>s.playedAtVideo!=null).map(s=>({
              id:s.id,start:s.caption.startTime,offset:s.deltaMs,speaker:s.caption.delivery?.speakerId,
              voice:c._voiceFor(s.caption)||'default',uncertain:s.caption.delivery?.uncertain,
            }))};
        }});
        return r.result;
      });
      if(!report) throw Error('Extension unavailable');
      report.cues=report.cues.filter(s=>!seen.has(s.id) && seen.add(s.id));
      console.log(JSON.stringify(report));
    }
  } finally {await ctx.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
