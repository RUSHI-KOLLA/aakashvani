// AakashVani — regression tests for the dubbing-accuracy fixes:
//   1. Commit timer: pending text commits without any further caption arrival,
//      first at the soft deadline (word gate passed), otherwise at the hard cap.
//   2. Anchor hardening: an anchor match must sit at the HEAD or TAIL of the
//      committed chain; a mid-chain match never strips fresh speech.
//   3. invalidateCaption(): caption correction cancels ONLY segments for the
//      corrected caption — queued, in-flight, and not-yet-playing scheduler
//      segments — and never touches the generation counter or playing audio.
//   4. Playback failure: a failing <audio> element is retried (bounded) and the
//      segment is marked failed — never silently counted as played.
//
// Run: node extension/tests/test_accuracy_fixes.js

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const { TranscriptController } = require('../src/popup/transcript_controller');

let _pass = 0, _fail = 0;
function assert(cond, msg) { if (cond) { _pass++; } else { _fail++; console.error(`  FAIL: ${msg}`); } }
function assertEq(actual, expected, msg) {
  if (actual === expected) { _pass++; }
  else { _fail++; console.error(`  FAIL: ${msg} — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`); }
}
function section(name) { console.log(`\n--- ${name} ---`); }
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const tokens = (t) => (t || '').match(/\S+/g) || [];

const SYNC_SRC = fs.readFileSync(path.join(__dirname, '../src/popup/sync_controller.js'), 'utf8');
const TC_SRC = fs.readFileSync(path.join(__dirname, '../src/popup/transcript_controller.js'), 'utf8');
const PERSISTENT_CACHE_SRC = fs.readFileSync(path.join(__dirname, '../src/popup/persistent_cache.js'), 'utf8');

// ─────────────────────────────────────────────────────────────
// Part A: TranscriptController unit behavior
// ─────────────────────────────────────────────────────────────

async function testCommitTimerSoftDeadline() {
  section('Commit timer: silent caption commits without a second observation');
  const tc = new TranscriptController({
    config: {
      MIN_STABILITY_MS: 100, MAX_STABILITY_MS: 150, HARD_CAP_STABILITY_MS: 600,
      MIN_OBSERVATIONS: 99,           // 'stable' path never fires — only the timer can commit
      MIN_PHRASE_WORDS: 3,
    },
  });
  const timerCommits = [];
  tc.onTimerCommit = (segs) => timerCommits.push(...segs);
  const caption = {
    id: 'timer-1', source: 'texttrack', text: 'hello world foo bar',
    startTime: 10, endTime: 12, duration: 2, capturedAt: Date.now(),
  };
  tc.reconcile(caption);            // single observation, then silence
  assertEq(tc.uncommitted.length > 0 ? 1 : 0, 1, 'text pending after first observation');
  await delay(400);                  // > MAX_STABILITY_MS (150ms); re-arm loop must fire
  assert(tc.committedPrefix.includes('hello world foo bar'),
    `committed via timer without second observation (got "${tc.committedPrefix}")`);
  assert(timerCommits.length >= 1, 'onTimerCommit fired with committed segments');
}

async function testCommitTimerHardCap() {
  section('Commit timer: word-gate blocked text still commits by the hard cap');
  const tc = new TranscriptController({
    config: {
      MIN_STABILITY_MS: 100, MAX_STABILITY_MS: 150, HARD_CAP_STABILITY_MS: 350,
      MIN_OBSERVATIONS: 99, MIN_PHRASE_WORDS: 6,   // 2-word text can never pass the gate
    },
  });
  tc.onTimerCommit = () => {};
  const caption = {
    id: 'timer-2', source: 'texttrack', text: 'hello world',
    startTime: 5, endTime: 6, duration: 1, capturedAt: Date.now(),
  };
  tc.reconcile(caption);
  await delay(200);
  assertEq(tc.committedPrefix, '', 'not committed before the hard cap');
  await delay(400);                  // now past the 350ms hard cap
  assert(tc.committedPrefix.includes('hello world'),
    `hard cap forces commitment (got "${tc.committedPrefix}")`);
}

async function testAnchorHeadAndTail() {
  section('Anchor hardening: head/tail anchors only, no mid-chain stripping');
  const mk = () => {
    const tc = new TranscriptController({});
    tc.committedPrefix = 'alpha beta gamma delta epsilon zeta';
    tc.committedWords = tokens(tc.committedPrefix);
    tc.uncommitted = '';
    tc._maxCommittedCueTime = 100;
    return tc;
  };
  // (a) Mid-chain match must NOT strip: 'beta gamma delta' appears inside the
  //     committed chain but neither at its head nor tail.
  const a = mk();
  a.reconcile({ id: 'm1', source: 'texttrack', text: 'beta gamma delta', startTime: 101, endTime: 102, duration: 1, capturedAt: Date.now() });
  assert(a.uncommitted.includes('beta'),
    `mid-chain match must not strip fresh words (pending="${a.uncommitted}")`);

  // (b) Tail anchor (sliding window) still strips the overlap.
  // (committed chain must END at the overlap for a tail anchor to apply)
  const b = (() => {
    const tc = new TranscriptController({});
    tc.committedPrefix = 'alpha beta gamma delta';
    tc.committedWords = tokens(tc.committedPrefix);
    tc.uncommitted = '';
    tc._maxCommittedCueTime = 100;
    return tc;
  })();
  b.reconcile({ id: 'm2', source: 'texttrack', text: 'gamma delta along the river', startTime: 102, endTime: 103, duration: 1, capturedAt: Date.now() });
  assertEq(b.uncommitted, 'along the river', 'tail overlap stripped, new words kept');

  // (c) Head anchor (full window re-show) strips the re-shown prefix.
  const c = mk();
  c.reconcile({ id: 'm3', source: 'texttrack', text: 'alpha beta gamma delta epsilon zeta and beyond', startTime: 103, endTime: 104, duration: 1, capturedAt: Date.now() });
  assertEq(c.uncommitted, 'and beyond', 'head re-show stripped, new words kept');
}

// ─────────────────────────────────────────────────────────────
// Sandbox for SyncController-level tests
// ─────────────────────────────────────────────────────────────

function makeSandbox({ audioBehavior = 'ok' } = {}) {
  const ttsLog = [];
  const playAttempts = { count: 0 };

  const chrome = {
    runtime: {
      onMessage: { addListener() {} },
      sendMessage(msg) {
        if (msg.type === 'TRANSLATE') return Promise.resolve({ ok: true, translated: `T:${msg.text}` });
        if (msg.type === 'TTS_ONLY') {
          ttsLog.push({ text: msg.text, backend: msg.backend });
          return Promise.resolve({ ok: true, audio: Buffer.from('RIFF-mock-audio').toString('base64'), duration_seconds: 2.5, request_id: 'req-1' });
        }
        if (msg.type === 'PREPARE_LANGUAGE') return Promise.resolve({ ok: true, translator: true, checkpoint: 'started' });
        return Promise.resolve({ ok: false, error: `unknown ${msg.type}` });
      },
    },
    storage: {
      local: {
        get(_keys, cb) { cb({ mode: 'auto', language: 'te-IN', ttsBackend: 'piper', ducking: 10 }); },
      },
      onChanged: { addListener() {} },
    },
  };

  let failCounter = 0;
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
    play() {
      playAttempts.count++;
      if (audioBehavior === 'always-fail') return Promise.reject(new Error('decode failed'));
      if (audioBehavior === 'flaky' && failCounter < 2) { failCounter++; return Promise.reject(new Error('transient')); }
      this.paused = false;
      if (this.onended) setTimeout(() => this.onended && this.onended(), 5);
      return Promise.resolve();
    }
    pause() { this.paused = true; }
  }

  class MockAudioPlayoutNode {
    constructor() { this.pushLog = []; }
    push() {}
    clear() {}
    duck() {}
    unduck() {}
    getState() { return { scheduledSources: 0, jitterBuffer: { depth: 0 } }; }
  }

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    chrome,
    setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Map, Set, Array, Object, String, Number, Boolean,
    Promise, RegExp, Error, Uint8Array,
    URL: { createObjectURL: () => 'blob:mock', revokeObjectURL: () => {} },
    Blob: class Blob { constructor(parts) { this.parts = parts; } },
    atob: (v) => Buffer.from(v, 'base64').toString('binary'),
    Audio: MockAudio,
    AudioPlayoutNode: MockAudioPlayoutNode,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.module = { exports: {} };
  vm.createContext(sandbox);
  vm.runInContext(PERSISTENT_CACHE_SRC, sandbox, { filename: 'persistent_cache.js' });
  vm.runInContext(TC_SRC, sandbox, { filename: 'transcript_controller.js' });
  vm.runInContext(SYNC_SRC, sandbox, { filename: 'sync_controller.js' });
  return { sandbox, controller: sandbox.window.__aakashvani, playAttempts };
}

function makeCaption(id, text, startTime) {
  return {
    id, text, startTime, endTime: startTime + 2, duration: 2,
    source: 'texttrack', untimed: false, capturedAt: Date.now(),
  };
}

async function makeReadySegment(controller, id, text, startTime) {
  controller.ingestCaption(makeCaption(id, text, startTime));
  await delay(150);
  return controller.scheduler.segments.find((s) => s.caption.sourceId === id);
}

async function testSpeculativeWarming() {
  section('speculative warming: fires for Piper (not skipped), caches under commit path keys, single-flight');
  const { controller } = makeSandbox();
  const hook = controller.transcriptController.onSpeculativeTranslate;
  assert(typeof hook === 'function', 'speculative hook assigned at attach time');

  // Piper is skipped today — now it must fire.
  const text = 'alpha bravo charlie delta echo foxtrot';
  await hook(text, { id: 'spec-1', source: 'dom' });
  const ttsCacheKey = [...controller._ttsCache.keys()].find(k => k.includes('T:'));
  assert(ttsCacheKey, `speculative TTS cached under commit-path key (got ${JSON.stringify([...controller._ttsCache.keys()])})`);
  const translationKey = `${text}|te-IN|auto`;
  assert(controller._translationCache.get(translationKey), 'translated text cached under commit-path key');

  // Single-flight: a call in flight must be skipped; a second finished call clears the flag.
  controller._speculativeInFlight = true;
  const before = controller._ttsCache.size;
  await hook(text, { id: 'spec-2', source: 'dom' });   // must be a cheap no-op
  assertEq(controller._ttsCache.size, before, 'single-flight: in-flight speculation is skipped');
  controller._speculativeInFlight = false;
  await hook(text, { id: 'spec-2', source: 'dom' });  // flag released -> runs again
  assert(controller._ttsCache.size >= before, 'single-flight: flag released, speculation runs again');

  // Unpronounceable text is dropped before any network call.
  const before2 = controller._ttsCache.size;
  const r = await controller.processLine({ id: 'x', text: '>>', startTime: 1 }, 0).catch(() => null);
  assertEq(r, null, 'punctuation-only text dropped');
  assertEq(controller._ttsCache.size, before2, 'no network call for punctuation-only text');
}

async function testTargetedInvalidation() {
  section('invalidateCaption cancels only the corrected caption');
  const { controller } = makeSandbox();
  const segA = await makeReadySegment(controller, 'capA', 'alpha bravo charlie delta echo foxtrot.', 1);
  const segB = await makeReadySegment(controller, 'capB', 'hotel india juliet kilo lima mike november.', 4);
  assert(segA, 'caption A produced a scheduler segment');
  assert(segB, 'caption B produced a scheduler segment');
  const genBefore = controller._generation;

  const n = controller.invalidateCaption('capA');
  assert(n >= 1, `invalidateCaption reported cancellations (${n})`);
  assertEq(controller._generation, genBefore, 'generation is NOT bumped (playback of other segments unaffected)');
  assertEq(segA.state, 'discarded', 'corrected caption segment discarded');
  assertEq(segB.state, 'ready', 'unrelated segment stays ready');
  const tcSegs = controller.transcriptController.segments;
  for (const s of tcSegs.filter((s) => s.sourceId === 'capA')) {
    assertEq(s.state, 'cancelled', 'transcript segment for corrected caption cancelled');
  }
  for (const s of tcSegs.filter((s) => s.sourceId === 'capB')) {
    assert(s.state !== 'cancelled', 'transcript segment for other caption untouched');
  }

  // Playing segments are NEVER interrupted.
  const { controller: c2 } = makeSandbox();
  const seg2 = await makeReadySegment(c2, 'capP', 'papa quebec romeo sierra tango uniform.', 1);
  assert(seg2, 'segment ready');
  seg2.state = 'playing';
  c2.invalidateCaption('capP');
  assertEq(seg2.state, 'playing', 'playing segment is never cut off mid-word');
}

async function testQueueDropped() {
  section('invalidateCaption drops only queued entries, leaves others');
  const { controller } = makeSandbox();
  controller.queue.push({ id: 'capQ', text: 'queued one', startTime: 1 });
  controller.queue.push({ id: 'capKeep', text: 'queued two', startTime: 2 });
  controller.invalidateCaption('capQ');
  assertEq(controller.queue.length, 1, 'one queued segment remains');
  assertEq(controller.queue[0].id, 'capKeep', 'the unrelated queued caption survives');
}

async function testPlaybackRetryThenFail() {
  section('audio failure: bounded retries, then marked failed — never silently "played"');
  const { controller, playAttempts } = makeSandbox({ audioBehavior: 'always-fail' });
  // Build a ready segment directly and play it.
  controller.video = null;
  controller.scheduler.setVideo(null);
  const seg = {
    id: 'seg-fail-1', sequenceNumber: 0, generation: controller._generation,
    caption: { id: 'capFail', sourceId: 'capFail', text: 'this audio will not play' },
    targetStart: 0, targetEnd: 2, baseDuration: 2, originalTargetStart: 0,
    state: 'ready', scheduledAt: null, targetLanguage: 'te-IN',
    audioBase64: Buffer.from('RIFF-broken').toString('base64'), playbackRetries: 0,
    audio: null,
  };
  seg.audio = controller.scheduler._createAudio(seg.audioBase64);
  controller.scheduler.segments.push(seg);
  let failedReason = null;
  controller.scheduler.onSegmentFailed = (_s, reason) => { failedReason = reason; };
  controller.scheduler._playSegment(controller.scheduler.segments.length - 1);
  await delay(1200); // initial fail + 2 retries at 300ms
  assert(playAttempts.count >= 3, `initial attempt + 2 retries (got ${playAttempts.count} play() calls)`);
  assertEq(seg.state, 'discarded', 'segment discarded after exhausting retries');
  assertEq(failedReason, 'audio-playback-failed', 'onSegmentFailed reported the reason');
}

async function testPlaybackRetryThenSuccess() {
  section('audio failure: transient errors recover on retry');
  const { controller, playAttempts } = makeSandbox({ audioBehavior: 'flaky' });
  const seg = {
    id: 'seg-flaky-1', sequenceNumber: 1, generation: controller._generation,
    caption: { id: 'capFlaky', sourceId: 'capFlaky', text: 'transient failure then ok' },
    targetStart: 0, targetEnd: 2, baseDuration: 2, originalTargetStart: 0,
    state: 'ready', scheduledAt: null, targetLanguage: 'te-IN',
    audioBase64: Buffer.from('RIFF-mock-audio').toString('base64'), playbackRetries: 0,
    audio: null,
  };
  seg.audio = controller.scheduler._createAudio(seg.audioBase64);
  controller.scheduler.segments.push(seg);
  controller.scheduler._playSegment(controller.scheduler.segments.length - 1);
  await delay(1200);
  assert(playAttempts.count >= 2, `retried after transient failure (${playAttempts.count} play() calls)`);
  assertEq(seg.state, 'completed', 'segment completed after successful retry');
}

async function run() {
  await testSpeculativeWarming();
  await testCommitTimerSoftDeadline();
  await testCommitTimerHardCap();
  await testAnchorHeadAndTail();
  await testTargetedInvalidation();
  await testQueueDropped();
  await testPlaybackRetryThenFail();
  await testPlaybackRetryThenSuccess();

  console.log(`\n${'='.repeat(60)}`);
  console.log(`ACCURACY FIXES: ${_pass} passed, ${_fail} failed`);
  console.log(`${'='.repeat(60)}`);
  process.exit(_fail > 0 ? 1 : 0);
}

run().catch((e) => { console.error('FATAL', e); process.exit(1); });
