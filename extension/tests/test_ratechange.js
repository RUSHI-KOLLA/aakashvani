// AakashVani ratechange handling tests.
// Executes the REAL content.js and sync_controller.js inside a deterministic
// DOM/TextTrack/chrome/audio harness. No browser required.
// Run: node extension/tests/test_ratechange.js

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const CONTENT_SRC = fs.readFileSync(path.join(ROOT, 'src/popup/content.js'), 'utf8');
const SYNC_SRC = fs.readFileSync(path.join(ROOT, 'src/popup/sync_controller.js'), 'utf8');
const PERSISTENT_CACHE_SRC = fs.readFileSync(path.join(ROOT, 'src/popup/persistent_cache.js'), 'utf8');

let _pass = 0;
let _fail = 0;
function assert(cond, msg) {
  if (cond) { _pass++; }
  else { _fail++; console.error(`  FAIL: ${msg}`); }
}
function assertEq(actual, expected, msg) {
  if (actual === expected) { _pass++; }
  else {
    _fail++;
    console.error(`  FAIL: ${msg} — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}
function assertClose(actual, expected, tolerance, msg) {
  if (Math.abs(actual - expected) <= tolerance) { _pass++; }
  else {
    _fail++;
    console.error(`  FAIL: ${msg} — got ${actual}, expected ${expected} (±${tolerance})`);
  }
}
function section(name) { console.log(`\n--- ${name} ---`); }
function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function createEnv(options = {}) {
  const withController = options.withController !== false;
  const fakeClock = options.fakeClock === true;
  const logs = [];
  const enqueued = [];
  const played = [];
  const docListeners = {};
  const mutationObservers = [];
  const trackList = [];
  const domSegment = { textContent: '' };

  // Optional deterministic clock for replaying captured YouTube caption
  // sequences without waiting in real time.
  let now = 0;
  let nextTimerId = 1;
  const timers = [];
  const fakeSetTimeout = (fn, ms) => {
    const id = nextTimerId++;
    timers.push({ id, at: now + (Number(ms) || 0), fn });
    return id;
  };
  const fakeClearTimeout = (id) => {
    const idx = timers.findIndex((t) => t.id === id);
    if (idx >= 0) timers.splice(idx, 1);
  };
  function advance(ms) {
    const target = now + (Number(ms) || 0);
    for (;;) {
      timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = timers[0];
      if (!next || next.at > target) break;
      timers.shift();
      now = next.at;
      next.fn();
    }
    now = target;
  }

  const video = {
    currentTime: 5.7,
    paused: false,
    seeking: false,
    volume: 1,
    playbackRate: 1, // Default playback rate
    _listeners: {},
    textTracks: trackList,
    addEventListener(ev, fn) { (this._listeners[ev] ||= []).push(fn); },
    removeEventListener(ev, fn) {
      this._listeners[ev] = (this._listeners[ev] || []).filter((f) => f !== fn);
    },
    dispatch(ev) { for (const fn of (this._listeners[ev] || [])) fn(); },
  };

  trackList.addEventListener = (ev, fn) => { (trackList._listeners ||= {}); (trackList._listeners[ev] ||= []).push(fn); };
  trackList.removeEventListener = (ev, fn) => {
    trackList._listeners = trackList._listeners || {};
    trackList._listeners[ev] = (trackList._listeners[ev] || []).filter((f) => f !== fn);
  };
  trackList.dispatch = (ev) => { for (const fn of ((trackList._listeners || {})[ev] || [])) fn(); };

  function makeTrack(cue) {
    const listeners = {};
    const track = {
      mode: 'showing',
      activeCues: cue ? [cue] : [],
      addEventListener(ev, fn) { (listeners[ev] ||= []).push(fn); },
      removeEventListener(ev, fn) { listeners[ev] = (listeners[ev] || []).filter((f) => f !== fn); },
      dispatch(ev) { for (const fn of (listeners[ev] || [])) fn(); },
    };
    trackList.push(track);
    trackList.dispatch('addtrack');
    return track;
  }

  const player = { className: 'html5-video-player' };
  const fakeDocument = {
    body: { className: 'body' },
    querySelector(sel) {
      if (sel === 'video') return video;
      if (sel === '.html5-video-player') return player;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '.ytp-caption-segment') return [domSegment];
      return [];
    },
    addEventListener(ev, fn) { (docListeners[ev] ||= []).push(fn); },
    dispatch(ev) { for (const fn of (docListeners[ev] || [])) fn(); },
  };

  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; this.connected = false; }
    observe() { this.connected = true; mutationObservers.push(this); }
    disconnect() {
      this.connected = false;
      const idx = mutationObservers.indexOf(this);
      if (idx >= 0) mutationObservers.splice(idx, 1);
    }
  }

  function triggerMutations() {
    for (const observer of [...mutationObservers]) {
      if (observer.connected) observer.cb([], observer);
    }
  }

  function setDomText(text) {
    domSegment.textContent = text;
    triggerMutations();
  }

  const chrome = {
    runtime: {
      onMessage: { addListener() {} },
      sendMessage(msg) {
        if (msg.type === 'TRANSLATE') return Promise.resolve({ ok: true, translated: `T:${msg.text}` });
        if (msg.type === 'TTS_ONLY') return Promise.resolve({ ok: true, audio: Buffer.from('RIFF').toString('base64') });
        return Promise.resolve({ ok: false, error: `unknown ${msg.type}` });
      },
    },
    storage: {
      local: {
        get(_keys, cb) {
          cb({ mode: 'auto', language: 'te-IN', ttsBackend: 'piper', ducking: 1, ...(options.settings || {}) });
        },
      },
      onChanged: { addListener() {} },
    },
  };

  class MockAudio {
    constructor(url) {
      this._blobUrl = url;
      this.preload = 'auto';
      this.preservesPitch = true;
      this.playbackRate = 1;
      this.currentTime = 0;
      this.duration = 1;
      this.paused = true;
      this.readyState = 4; // HAVE_ENOUGH_DATA - metadata loaded
      // Simulate onloadedmetadata firing synchronously for tests
      if (this.onloadedmetadata) {
        setTimeout(() => this.onloadedmetadata(), 0);
      }
    }
    play() {
      this.paused = false;
      played.push({ url: this._blobUrl, videoTime: video.currentTime });
      return Promise.resolve();
    }
    pause() { this.paused = true; }
  }

  const sandbox = {
    console: {
      log: (...args) => logs.push(args.map(String).join(' ')),
      warn: (...args) => logs.push('WARN ' + args.map(String).join(' ')),
      error: (...args) => logs.push('ERROR ' + args.map(String).join(' ')),
    },
    chrome,
    document: fakeDocument,
    MutationObserver: FakeMutationObserver,
    setTimeout: fakeClock ? fakeSetTimeout : setTimeout,
    clearTimeout: fakeClock ? fakeClearTimeout : clearTimeout,
    setInterval,
    clearInterval,
    Date: fakeClock ? { now: () => now } : Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Uint8Array,
    URL: { createObjectURL: () => 'blob:mock', revokeObjectURL: () => {} },
    Blob: class Blob { constructor(parts) { this.parts = parts; } },
    atob: (value) => Buffer.from(value, 'base64').toString('binary'),
    Audio: MockAudio,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  // Assign chrome mock to sandbox so sync_controller.js can access it
  sandbox.chrome = chrome;

  // Load PersistentCache into sandbox (needed by SyncController constructor)
  vm.runInContext(PERSISTENT_CACHE_SRC, sandbox, { filename: 'persistent_cache.js' });

  if (withController) {
    vm.runInContext(SYNC_SRC, sandbox, { filename: 'sync_controller.js' });
    const controller = sandbox.window.__aakashvani;
    const realEnqueue = controller.enqueue.bind(controller);
    controller.enqueue = (caption) => {
      enqueued.push({ ...caption });
      return realEnqueue(caption);
    };
  } else {
    sandbox.window.__aakashvani = {
      attach() {},
      enqueue(caption) { enqueued.push({ ...caption }); },
      flush() {},
      invalidateCaption() {},
      pauseDubbed() {},
      resumeDubbed() {},
      showBanner() {},
    };
  }

  vm.runInContext(CONTENT_SRC, sandbox, { filename: 'content.js' });

  return {
    sandbox,
    video,
    trackList,
    makeTrack,
    setDomText,
    triggerMutations,
    enqueued,
    played,
    logs,
    advance,
    getNow: () => now,
    controller: sandbox.window.__aakashvani,
  };
}

// Helper to add a segment and ensure it plays
function addPlayingSegment(env, id, text, startTime, endTime, duration) {
  const audio = Buffer.from('RIFF').toString('base64');
  env.controller.scheduler.addSegment(
    { id, text, startTime, endTime, untimed: true, duration },
    audio
  );
}

// Helper to add a pending segment (not yet playing)
function addPendingSegment(env, id, text, startTime, endTime, duration) {
  const audio = Buffer.from('RIFF').toString('base64');
  env.controller.scheduler.addSegment(
    { id, text, startTime, endTime, untimed: true, duration },
    audio
  );
}

async function testRateChange05x() {
  section('Ratechange 0.5x: pending segments stretched 2x, audio.playbackRate = 0.5');
  const env = createEnv({ withController: true, fakeClock: true });
  env.video.playbackRate = 1;
  env.controller.scheduler.setVideo(env.video);

  // Add segments with video time low so targetStart is based on caption times
  env.video.currentTime = 5;
  addPlayingSegment(env, 'seg-1', 'Test segment one', 10, 13, 3);
  addPendingSegment(env, 'seg-2', 'Test segment two', 13, 16, 3);
  
  // Now advance video time past playAt for seg-1
  // seg-1: targetStart = max(5.5, 9.7) = 9.7, playAt = 9.7 - 0.3 = 9.4
  env.video.currentTime = 10;
  env.controller.scheduler.tick();
  
  const seg1 = env.controller.scheduler.segments.find(s => s.id === 'seg-1');
  const seg2 = env.controller.scheduler.segments.find(s => s.id === 'seg-2');
  assertEq(seg1.state, 'playing', 'seg-1 should be playing');
  assertEq(seg2.state, 'ready', 'seg-2 should be ready');
  
  const origTargetStart2 = seg2.targetStart;
  const origTargetEnd2 = seg2.targetEnd;
  const origDur2 = origTargetEnd2 - origTargetStart2;
  
  // Simulate ratechange to 0.5x
  env.video.playbackRate = 0.5;
  env.controller.handleRateChange(0.5);
  env.controller.scheduler.tick();

  // Verify targetStart unchanged (anchored to video timeline)
  assertEq(seg2.targetStart, origTargetStart2, 'seg-2 targetStart unchanged');
  
  // targetEnd is video-time and stays unscaled; only audio.playbackRate changes.
  assertClose(seg2.targetEnd, origTargetEnd2, 0.01, 'targetEnd unchanged at 0.5x (video-time)');
  
  // Verify the currently playing segment has playbackRate = 0.5
  assertEq(seg1.audio.playbackRate, 0.5, 'playing segment playbackRate = 0.5');
  
  env.controller.scheduler.stopTickMonitor();
}

async function testRateChange2x() {
  section('Ratechange 2x: pending segments compressed 2x, audio.playbackRate = 2');
  const env = createEnv({ withController: true, fakeClock: true });
  env.video.playbackRate = 1;
  env.controller.scheduler.setVideo(env.video);

  env.video.currentTime = 5;
  addPlayingSegment(env, 'seg-1', 'Test segment one', 10, 13, 3);
  addPendingSegment(env, 'seg-2', 'Test segment two', 13, 16, 3);
  
  env.video.currentTime = 10;
  env.controller.scheduler.tick();
  
  const seg1 = env.controller.scheduler.segments.find(s => s.id === 'seg-1');
  const seg2 = env.controller.scheduler.segments.find(s => s.id === 'seg-2');
  assertEq(seg1.state, 'playing', 'seg-1 should be playing');
  
  const origTargetStart2 = seg2.targetStart;
  const origTargetEnd2 = seg2.targetEnd;
  const origDur2 = origTargetEnd2 - origTargetStart2;
  
  // Simulate ratechange to 2x
  env.video.playbackRate = 2;
  env.controller.handleRateChange(2);
  env.controller.scheduler.tick();

  // Verify targetStart unchanged
  assertEq(seg2.targetStart, origTargetStart2, 'seg-2 targetStart unchanged');
  
  // targetEnd is video-time and stays unscaled; only audio.playbackRate changes.
  assertClose(seg2.targetEnd, origTargetEnd2, 0.01, 'targetEnd unchanged at 2x (video-time)');
  
  // Verify the currently playing segment has playbackRate = 2
  assertEq(seg1.audio.playbackRate, 2, 'playing segment playbackRate = 2');
  
  env.controller.scheduler.stopTickMonitor();
}

async function testRateChangeDuringPlayback() {
  section('Ratechange during playback: current segment completes at adjusted rate, next segments scheduled correctly');
  const env = createEnv({ withController: true, fakeClock: true });
  env.video.playbackRate = 1;
  env.controller.scheduler.setVideo(env.video);

  env.video.currentTime = 5;
  addPlayingSegment(env, 'seg-1', 'Playing segment', 10, 13, 3);
  addPendingSegment(env, 'seg-2', 'Next segment', 13, 16, 3);
  addPendingSegment(env, 'seg-3', 'Following segment', 16, 19, 3);
  
  env.video.currentTime = 10;
  env.controller.scheduler.tick();
  
  const seg1 = env.controller.scheduler.segments.find(s => s.id === 'seg-1');
  const seg2 = env.controller.scheduler.segments.find(s => s.id === 'seg-2');
  const seg3 = env.controller.scheduler.segments.find(s => s.id === 'seg-3');
  assertEq(seg1.state, 'playing', 'seg-1 should be playing');
  assertEq(seg2.state, 'ready', 'seg-2 should be ready');
  assertEq(seg3.state, 'ready', 'seg-3 should be ready');
  
  const origTargetStart2 = seg2.targetStart;
  const origTargetStart3 = seg3.targetStart;
  const origDur2 = seg2.targetEnd - seg2.targetStart;
  const origDur3 = seg3.targetEnd - seg3.targetStart;
  
  // Change rate to 0.5x while seg-1 is playing
  env.video.playbackRate = 0.5;
  env.controller.handleRateChange(0.5);
  env.controller.scheduler.tick();
  
  // seg-1 (playing) should have playbackRate = 0.5
  assertEq(seg1.audio.playbackRate, 0.5, 'playing segment playbackRate updated to 0.5');
  
  // targetEnd is video-time and stays unscaled for ready segments too.
  assertClose(seg2.targetEnd, seg2.targetStart + origDur2, 0.01, 'seg-2 targetEnd unchanged');
  assertClose(seg3.targetEnd, seg3.targetStart + origDur3, 0.01, 'seg-3 targetEnd unchanged');
  
  // targetStart should remain unchanged (anchored to video timeline)
  assertEq(seg2.targetStart, origTargetStart2, 'seg-2 targetStart unchanged');
  assertEq(seg3.targetStart, origTargetStart3, 'seg-3 targetStart unchanged');
  
  // seg-1 (playing) targetEnd is also video-time and unchanged.
  assertClose(seg1.targetEnd, 13, 0.01, 'seg-1 targetEnd unchanged');
  
  // Advance video time past seg-1's new targetEnd and tick - seg-1 should complete
  // new targetEnd = seg1.targetStart + origDur1/0.5 = 9.7 + (13-9.7)/0.5 = 9.7 + 6.6 = 16.3
  env.video.currentTime = 17;
  // Simulate audio completion by advancing currentTime
  seg1.audio.currentTime = seg1.audio.duration;
  env.controller.scheduler.tick();
  assertEq(seg1.state, 'completed', 'seg-1 completed');
  
  env.controller.scheduler.stopTickMonitor();
}

async function testRateChangeWithSeek() {
  section('Ratechange + seek combination: generation invalidation still works');
  const env = createEnv({ withController: true, fakeClock: true });
  env.video.playbackRate = 1;
  env.controller.scheduler.setVideo(env.video);

  env.video.currentTime = 5;
  addPlayingSegment(env, 'seg-1', 'Before seek', 10, 13, 3);
  addPendingSegment(env, 'seg-2', 'After seek old gen', 13, 16, 3);
  
  env.video.currentTime = 10;
  env.controller.scheduler.tick();
  
  const seg1 = env.controller.scheduler.segments.find(s => s.id === 'seg-1');
  const seg2 = env.controller.scheduler.segments.find(s => s.id === 'seg-2');
  assertEq(seg1.state, 'playing', 'seg-1 should be playing');
  
  const originalGen = seg2.generation;
  const origTargetStart2 = seg2.targetStart;
  const origTargetEnd2 = seg2.targetEnd;
  const origDur2 = origTargetEnd2 - origTargetStart2;
  
  // Simulate ratechange first
  env.video.playbackRate = 0.5;
  env.controller.handleRateChange(0.5);
  env.controller.scheduler.tick();
  
  // Verify seg-2 was updated (same generation)
  assert(seg2.generation === originalGen, 'seg-2 still same generation after ratechange');
  assertClose(seg2.targetEnd, origTargetEnd2, 0.01, 'seg-2 targetEnd unchanged at 0.5x');
  assertEq(seg2.targetStart, origTargetStart2, 'seg-2 targetStart unchanged');
  
  // Now simulate a seek (which triggers generation increment via flush)
  env.video.currentTime = 30;
  env.controller.flush(); // This increments generation and invalidates old segments
  
  // seg-2 should now be discarded (old generation)
  assertEq(seg2.state, 'discarded', 'old generation segment discarded after seek');
  
  // Add a new segment after seek
  addPendingSegment(env, 'seg-3', 'After seek new gen', 30, 33, 3);
  const seg3 = env.controller.scheduler.segments.find(s => s.id === 'seg-3');
  assert(seg3.generation > originalGen, 'new segment has incremented generation');
  assertEq(seg3.state, 'ready', 'new segment is ready');
  
  env.controller.scheduler.stopTickMonitor();
}

async function testRepeatedRateChangeDoesNotCompound() {
  section('Repeated ratechange does not compound targetEnd');
  const env = createEnv({ withController: true, fakeClock: true });
  env.controller.scheduler.setVideo(env.video);

  env.video.currentTime = 5;
  addPendingSegment(env, 'seg-1', 'Segment', 10, 13, 3);
  const seg = env.controller.scheduler.segments.find(s => s.id === 'seg-1');
  const baseDur = seg.targetEnd - seg.targetStart;

  env.controller.handleRateChange(0.5);
  assertClose(seg.targetEnd, seg.targetStart + baseDur, 0.01, '0.5x leaves video-time span unchanged');

  // A second 0.5x event must not change the video-time span.
  env.controller.handleRateChange(0.5);
  assertClose(seg.targetEnd, seg.targetStart + baseDur, 0.01, 'repeated 0.5x does not change span');

  // Returning to 1x leaves the video-time span unchanged.
  env.controller.handleRateChange(1.0);
  assertClose(seg.targetEnd, seg.targetStart + baseDur, 0.01, 'returning to 1x leaves span unchanged');

  env.controller.scheduler.stopTickMonitor();
}

async function testPendingSegmentUsesCurrentRate() {
  section('Pending segment plays at the current rate after ratechange');
  const env = createEnv({ withController: true, fakeClock: true });
  env.controller.scheduler.setVideo(env.video);

  env.video.currentTime = 5;
  addPendingSegment(env, 'seg-1', 'Segment', 10, 13, 3);

  env.controller.handleRateChange(0.5);
  env.video.currentTime = 10;
  env.controller.scheduler.tick();

  const seg = env.controller.scheduler.segments.find(s => s.id === 'seg-1');
  assertEq(seg.state, 'playing', 'segment is playing');
  assertEq(seg.audio.playbackRate, 0.5, 'pending segment plays at 0.5x, not reset to 1.0');

  env.controller.scheduler.stopTickMonitor();
}

async function run() {
  await testRateChange05x();
  await testRateChange2x();
  await testRateChangeDuringPlayback();
  await testRateChangeWithSeek();
  await testRepeatedRateChangeDoesNotCompound();
  await testPendingSegmentUsesCurrentRate();

  console.log(`\n${'='.repeat(60)}`);
  console.log(`RATECHANGE TESTS: ${_pass} passed, ${_fail} failed`);
  console.log(`${'='.repeat(60)}`);
  process.exit(_fail > 0 ? 1 : 0);
}

run().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});