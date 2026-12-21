// AakashVani — replay-sync (cue-clock) regression tests:
//   1. CueTimeline: videoKey derivation, dedupe, LRU cap, hasTimeline() only
//      when a timeline was loaded from persisted storage (replay gating).
//   2. _wavSecondsFromBase64: exact duration from a RIFF/WAVE payload.
//   3. TimelineScheduler isochrony fit: audio longer than the remaining cue
//      slot is compressed (pitch preserved, cap 1.12x) against
//      min(own end, next cue start) so replayed cues chain without drift.
//   4. SyncLedger honesty: |delta| > 250ms is tagged SYNC_MISS and counted —
//      the metrics never claim sync that wasn't achieved.
//
// Run: node extension/tests/test_replay_sync.js

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let _pass = 0, _fail = 0;
function assert(cond, msg) { if (cond) { _pass++; } else { _fail++; console.error(`  FAIL: ${msg}`); } }
function assertEq(actual, expected, msg) {
  if (actual === expected) { _pass++; }
  else { _fail++; console.error(`  FAIL: ${msg} — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`); }
}
function assertClose(actual, expected, tol, msg) {
  if (Math.abs(actual - expected) <= tol) { _pass++; }
  else { _fail++; console.error(`  FAIL: ${msg} — got ${actual}, expected ~${expected} (tol ${tol})`); }
}
function section(name) { console.log(`\n--- ${name} ---`); }

const CUE_SRC = fs.readFileSync(path.join(__dirname, '../src/popup/cue_timeline.js'), 'utf8');
const SYNC_SRC = fs.readFileSync(path.join(__dirname, '../src/popup/sync_controller.js'), 'utf8');
const TC_SRC = fs.readFileSync(path.join(__dirname, '../src/popup/transcript_controller.js'), 'utf8');
const PERSISTENT_CACHE_SRC = fs.readFileSync(path.join(__dirname, '../src/popup/persistent_cache.js'), 'utf8');

// ─────────────────────────────────────────────────────────────
// Part A: CueTimeline
// ─────────────────────────────────────────────────────────────

function makeTimelineSandbox(href) {
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Map, Set, Array, Object, String, Number, Boolean,
    Promise, RegExp, Error,
    URL,
    // no indexedDB -> in-memory fallback path
  };
  sandbox.window = sandbox;
  sandbox.location = { href, origin: new URL(href).origin, pathname: new URL(href).pathname };
  sandbox.globalThis = sandbox;
  sandbox.module = { exports: {} };
  vm.createContext(sandbox);
  vm.runInContext(CUE_SRC, sandbox, { filename: 'cue_timeline.js' });
  return sandbox;
}

async function testCueTimeline() {
  section('CueTimeline: key, dedupe, caps, replay gating');
  const sb = makeTimelineSandbox('http://localhost:8080/test-video.html');
  const CueTimeline = sb.module.exports.CueTimeline;

  const tl = new CueTimeline();
  assertEq(tl.videoKey, 'url:http://localhost:8080/test-video.html', 'non-YouTube key = url origin+pathname');
  await tl.init(); // no IDB -> in-memory fallback, _loaded=true, _loadedFromStorage=false
  assertEq(tl.hasTimeline(), false, 'no persisted timeline -> NOT replay mode (first watch records)');

  assert(tl.record('Hello world, this is a test', 0, 3), 'first cue recorded');
  assertEq(tl.record('Hello world, this is a test', 0.02, 3), false, 'duplicate within 0.1s window rejected');
  assert(tl.record('The quick brown fox', 3, 6), 'second cue recorded');
  assertEq(tl.size, 2, 'size = 2 after dedupe');
  assertEq(tl.record('', 5, 6), false, 'empty text rejected');
  assertEq(tl.record('x', -1, 2), false, 'negative start rejected');

  // upcoming / range
  const up = tl.upcoming(2.5, 10);
  assertEq(up.length, 1, 'upcoming from 2.5 = only the 3s cue');
  assertEq(up[0].text, 'The quick brown fox', 'upcoming returns the right cue');

  // LRU cap per video
  for (let i = 0; i < 4100; i++) tl.record(`cue number ${i} text here`, 10 + i * 4, 13 + i * 4);
  assert(tl.size <= 4000, `cue count capped at MAX_CUES_PER_VIDEO (got ${tl.size})`);

  // YouTube watch URL keying
  const sb2 = makeTimelineSandbox('https://www.youtube.com/watch?v=abc123XYZ_0');
  const tl2 = new sb2.module.exports.CueTimeline();
  assertEq(tl2.videoKey, 'yt:abc123XYZ_0', 'YouTube watch URL keys as yt:<videoId>');
}

// ─────────────────────────────────────────────────────────────
// Part B: WAV duration parser
// ─────────────────────────────────────────────────────────────

function makeWavBase64(seconds, sampleRate = 22050) {
  const dataSize = Math.round(seconds * sampleRate * 2); // mono 16-bit
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + dataSize, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);          // PCM mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);                        // byteRate
  buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(dataSize, 40);
  return buf.toString('base64');
}

function loadSyncSandbox(href) {
  const chrome = {
    runtime: {
      onMessage: { addListener() {} },
      sendMessage() { return Promise.resolve({ ok: true }); },
    },
    storage: {
      local: { get(_k, cb) { cb({}); }, set(_k, cb) { if (cb) cb(); } },
      onChanged: { addListener() {} },
    },
  };
  class MockAudioPlayoutNode {
    push() {} clear() {} duck() {} unduck() {}
    getState() { return { scheduledSources: 0, jitterBuffer: { depth: 0 } }; }
  }
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    chrome,
    setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Map, Set, Array, Object, String, Number, Boolean,
    Promise, RegExp, Error, Uint8Array,
    URL: { createObjectURL: () => 'blob:mock', revokeObjectURL: () => {} },
    Blob: class { constructor(parts) { this.parts = parts; } },
    atob: (v) => Buffer.from(v, 'base64').toString('binary'),
    AudioPlayoutNode: MockAudioPlayoutNode,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.module = { exports: {} };
  vm.createContext(sandbox);
  if (href) {
    sandbox.location = {href};
    sandbox.URL = URL;
    vm.runInContext(CUE_SRC, sandbox);
  }
  vm.runInContext(PERSISTENT_CACHE_SRC, sandbox, { filename: 'persistent_cache.js' });
  vm.runInContext(TC_SRC, sandbox, { filename: 'transcript_controller.js' });
  vm.runInContext(SYNC_SRC, sandbox, { filename: 'sync_controller.js' });
  return sandbox;
}

function testWavParser() {
  section('_wavSecondsFromBase64: exact RIFF duration');
  const sandbox = loadSyncSandbox();
  const fn = vm.runInContext('_wavSecondsFromBase64', sandbox);
  assertClose(fn(makeWavBase64(2.705)), 2.705, 0.001, 'parses 2.705s WAV');
  assertClose(fn(makeWavBase64(5.0)), 5.0, 0.001, 'parses 5.0s WAV');
  assert(Number.isNaN(fn(Buffer.from('not a wav').toString('base64'))), 'non-WAV -> NaN');
}

// ─────────────────────────────────────────────────────────────
// Part C: scheduler isochrony fit + sync ledger
// ─────────────────────────────────────────────────────────────

function makeSchedulerSandbox() {
  const playAttempts = { count: 0 };
  class MockAudio {
    constructor(url) {
      this._blobUrl = url;
      this.preload = 'auto';
      this.preservesPitch = true;
      this.playbackRate = 1;
      this.currentTime = 0;
      this.duration = 1;
      this.paused = true;
      this.onended = null;
      this.onerror = null;
    }
    play() { playAttempts.count++; this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
  }
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Map, Set, Array, Object, String, Number, Boolean,
    Promise, RegExp, Error, Uint8Array,
    URL: { createObjectURL: () => 'blob:mock', revokeObjectURL: () => {} },
    Blob: class { constructor(parts) { this.parts = parts; } },
    atob: (v) => Buffer.from(v, 'base64').toString('binary'),
    Audio: MockAudio,
  };
  // loadSyncSandbox already ran SYNC_SRC; inject MockAudio before grabbing the class
  const full = loadSyncSandbox();
  full.Audio = MockAudio;
  const TimelineScheduler = vm.runInContext('TimelineScheduler', full);
  return { TimelineScheduler, playAttempts };
}

function mockVideo(t) {
  return { currentTime: t, paused: false, playbackRate: 1, volume: 1, muted: false };
}

async function testIsochronyFit() {
  section('Isochrony fit: over-long dub compressed to remaining slot, chain-packed');
  const { TimelineScheduler } = makeSchedulerSandbox();
  const sch = new TimelineScheduler();
  sch.video = mockVideo(0);

  // Cue 1: video 3s..6s, fixedStart timeline cue -> target 2.7s. Audio 5.06s.
  const cap1 = { id: 'tl-3000-0', text: 'fox', startTime: 3, endTime: 6, duration: 3, source: 'timeline', fixedStart: true };
  const seg1 = sch._makeSegment(cap1, 'AAAA', 5.06);
  assertEq(seg1.targetStart, 2.7, 'fixedStart cue targets start - AUDIO_LEAD');
  assert(seg1.fitRate === 1.12, `static fitRate capped at 1.12 (got ${seg1.fitRate.toFixed(3)})`);
  assertEq(seg1.audioDurationSeconds, 5.06, 'audio duration stored on segment');

  // Cue 2 at 6s -> target 5.7s
  const cap2 = { id: 'tl-6000-1', text: 'dog', startTime: 6, endTime: 9, duration: 3, source: 'timeline', fixedStart: true };
  const seg2 = sch._makeSegment(cap2, 'BBBB', 3.0);
  sch.segments.push(seg1, seg2);
  sch.currentIndex = 0;

  // Play seg1 exactly on time (video t = 2.7): remaining = min(6, 5.7) - 2.7 = 3.0
  sch.video.currentTime = 2.7;
  sch._playSegment(0);
  await Promise.resolve();
  assertEq(seg1.state, 'playing', 'seg1 playing');
  assertClose(seg1.audio.playbackRate, 1.12, 0.01, 'playbackRate = dur / remaining (chain-packed to next target)');
  assertEq(seg1.deltaMs, -300, 'lead is visible against source time');
  assertEq(seg1.scheduleErrorMs, 0, 'on time against schedule');

  // Late play: video t = 3.5 -> delta = 800ms -> SYNC_MISS, counted.
  const sch2 = new TimelineScheduler();
  sch2.video = mockVideo(3.5);
  const s2 = sch2._makeSegment(cap1, 'AAAA', 5.06);
  sch2.segments.push(s2);
  sch2.currentIndex = 0;
  sch2._playSegment(0);
  await Promise.resolve();
  assertEq(s2.syncStatus, 'SYNC_MISS', 'delta 800ms tagged SYNC_MISS');
  assertEq(sch2._segmentMetrics.syncMisses, 1, 'miss counted in metrics');
  assert(s2.deltaMs === 500, `deltaMs recorded honestly (${s2.deltaMs})`);

  // Ledger surfaces in getSegmentMetrics
  const m = sch2.getSegmentMetrics();
  assert(Array.isArray(m.syncLedger) && m.syncLedger.length === 1, 'syncLedger present in metrics');
  assertEq(m.syncLedger[0].status, 'SYNC_MISS', 'ledger entry carries SYNC_MISS status');
  assertEq(m.syncMisses, 1, 'metrics report syncMisses');
}

async function testFitCapAndShortAudio() {
  section('Isochrony fit: cap 1.12x, short audio untouched');
  const { TimelineScheduler } = makeSchedulerSandbox();
  const sch = new TimelineScheduler();
  sch.video = mockVideo(2.7);
  const cap = { id: 'c1', text: 'x', startTime: 3, endTime: 6, duration: 3, source: 'timeline', fixedStart: true };
  // 10s audio in 3s remaining -> would need 3.33x, capped at 1.12
  const seg = sch._makeSegment(cap, 'AAAA', 10);
  sch.segments.push(seg);
  sch.currentIndex = 0;
  sch._playSegment(0);
  await Promise.resolve();
  assertClose(seg.audio.playbackRate, 1.12, 0.01, 'fit capped at 1.12x');

  const sch2 = new TimelineScheduler();
  sch2.video = mockVideo(2.7);
  const seg2 = sch2._makeSegment(cap, 'BBBB', 2.0); // shorter than slot
  sch2.segments.push(seg2);
  sch2.currentIndex = 0;
  sch2._playSegment(0);
  await Promise.resolve();
  assertEq(seg2.audio.playbackRate, 1, 'short audio plays at 1x (no slow-down)');
}

// ─────────────────────────────────────────────────────────────

async function testVideoSwitch() {
  const sb = loadSyncSandbox('https://www.youtube.com/watch?v=firstVideo1');
  const c = sb.__aakashvani;
  c.settings.mode = 'edge';
  const video = {currentTime: 0, paused: true, volume: 1};
  c.attach(video);
  await c._timelineReady;
  const first = c._timeline;
  first.record('First video only.', 0, 3);
  const heard = [];
  c.enqueue = cap => heard.push(cap.text);
  c._timelinePump();
  assertEq(heard.length, 0, 'freshly recorded speech never replays on the same pass');
  first._loadedFromStorage = true;
  first.snapshot();
  c._timelinePump();
  assertEq(heard[0], 'First video only.', 'same video replay still works');
  assertEq(c.timelineOwnsCaptions(), false, 'an unsynthesized replay cannot suppress live captions');
  c.scheduler.segments.push({state:'ready', caption:{source:'timeline',startTime:0,endTime:3}});
  assertEq(c.timelineOwnsCaptions(), true, 'ready replay covers recorded interval');
  video.currentTime = 40;
  assertEq(c.timelineOwnsCaptions(), false, 'partial replay allows captions outside coverage');
  video.currentTime = 0;
  heard.length = 0;
  sb.location.href = 'https://www.youtube.com/watch?v=secondClip2';
  c.flush();
  c.attach(video);
  await c._timelineReady;
  c._timelinePump();
  assertEq(c._timeline.videoKey, 'yt:secondClip2', 'reused player switches timeline');
  assertEq(heard.length, 0, 'old dialogue never queued on new video');
  c._timeline.record('Second video only.', 1, 4);
  assertEq(first.size, 1, 'second video cannot overwrite first transcript');
}

(async () => {
  await testCueTimeline();
  await testVideoSwitch();
  testWavParser();
  await testIsochronyFit();
  await testFitCapAndShortAudio();
  console.log(`\n============================================================`);
  console.log(`REPLAY SYNC TESTS: ${_pass} passed, ${_fail} failed`);
  console.log(`============================================================`);
  process.exit(_fail > 0 ? 1 : 0);
})();
