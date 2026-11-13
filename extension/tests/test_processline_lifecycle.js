// AakashVani — regression tests for the Phase-2 pipeline integration layer:
//   - processLine() must not throw ReferenceError (pre-existing TDZ bug:
//     'backend' was referenced before its declaration — broke EVERY Phase-2
//     segment dispatch in the real pipeline)
//   - Lifecycle transitions committed→translating→synthesizing→queued must be
//     applied to TranscriptController segments during processLine
//   - pumpPipeline markPlaying + scheduler onSegmentCompleted→markCompleted wiring
//   - flush() must reset TranscriptController state (seek/navigation)
//   - Double-voice regression: Sarvam audio must play ONLY via TimelineScheduler
//     (never also pushed into AudioPlayoutNode), while Piper streaming chunks
//     must still play via AudioPlayoutNode.
//
// Run: node extension/tests/test_processline_lifecycle.js

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let _pass = 0, _fail = 0;
function assert(cond, msg) {
  if (cond) { _pass++; }
  else { _fail++; console.error(`  FAIL: ${msg}`); }
}
function assertEq(actual, expected, msg) {
  if (actual === expected) { _pass++; }
  else { _fail++; console.error(`  FAIL: ${msg} — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`); }
}
function section(name) { console.log(`\n--- ${name} ---`); }

const SYNC_SRC = fs.readFileSync(path.join(__dirname, '../src/popup/sync_controller.js'), 'utf8');
const TC_SRC = fs.readFileSync(path.join(__dirname, '../src/popup/transcript_controller.js'), 'utf8');
const PERSISTENT_CACHE_SRC = fs.readFileSync(path.join(__dirname, '../src/popup/persistent_cache.js'), 'utf8');

function makeSandbox(services = {}) {
  const ttsLog = [];
  const streamLog = [];
  const chrome = {
    runtime: {
      onMessage: { addListener() {} },
      sendMessage(msg) {
        if (msg.type === 'TRANSLATE') return Promise.resolve({ ok: true, translated: `T:${msg.text}` });
        if (msg.type === 'TTS_ONLY') {
          ttsLog.push({ text: msg.text, backend: msg.backend });
          return Promise.resolve({
            ok: true,
            audio: Buffer.from('RIFF-mock-audio').toString('base64'),
            duration_seconds: 2.5,
            request_id: 'req-123',
          });
        }
        if (msg.type === 'TTS_STREAM') {
          streamLog.push({ text: msg.text });
          return Promise.resolve({ ok: true, duration: 2.5, chunks: 5 });
        }
        return Promise.resolve({ ok: false, error: `unknown ${msg.type}` });
      },
    },
    storage: {
      local: {
        get(_keys, cb) { cb({ mode: 'auto', language: 'te-IN', ttsBackend: 'sarvam', ducking: 10 }); },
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
      this.onended = null;
      this.onerror = null;
    }
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
  }

  // Mock AudioPlayoutNode to avoid loading real implementation (which needs Web Audio API).
  // Records push() calls — the double-voice regression test asserts Sarvam audio
  // never reaches AudioPlayoutNode (it must play only via the TimelineScheduler).
  class MockAudioPlayoutNode {
    constructor() {
      this.pushLog = [];
      this.push = (pcm16, duration, sampleRate, channels) => {
        this.pushLog.push({ bytes: pcm16.length, duration, sampleRate, channels });
      };
      this.clear = () => {};
      this.duck = () => {};
      this.unduck = () => {};
      // Simulate playout activity: active while pushed chunks are pending.
      this.getState = () => ({
        scheduledSources: this.pushLog.length,
        jitterBuffer: { depth: this.pushLog.length },
      });
    }
  }

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    chrome,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    RegExp,
    Error,
    Uint8Array,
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

  // Load PersistentCache first (needed by SyncController constructor)
  vm.runInContext(PERSISTENT_CACHE_SRC, sandbox, { filename: 'persistent_cache.js' });

  // Load TranscriptController first (as manifest content_scripts ordering does),
  // then sync_controller.js which detects it as a window global.
  vm.runInContext(TC_SRC, sandbox, { filename: 'transcript_controller.js' });
  vm.runInContext(SYNC_SRC, sandbox, { filename: 'sync_controller.js' });

  const controller = sandbox.window.__aakashvani;
  return { sandbox, controller, ttsLog, streamLog, chrome };
}

function makeSandboxWithPiper() {
  const ttsLog = [];
  const streamLog = [];
  const messageListeners = [];
  const chrome = {
    runtime: {
      onMessage: { addListener(fn) { messageListeners.push(fn); } },
      sendMessage(msg) {
        if (msg.type === 'TRANSLATE') return Promise.resolve({ ok: true, translated: `T:${msg.text}` });
        if (msg.type === 'TTS_ONLY') {
          ttsLog.push({ text: msg.text, backend: msg.backend });
          return Promise.resolve({
            ok: true,
            audio: Buffer.from('RIFF-mock-audio').toString('base64'),
            duration_seconds: 2.5,
            request_id: 'req-123',
          });
        }
        if (msg.type === 'TTS_STREAM') {
          streamLog.push({ text: msg.text });
          return Promise.resolve({ ok: true, duration: 2.5, chunks: 5 });
        }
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
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
  }

  class MockAudioPlayoutNode {
    constructor() {
      this.pushLog = [];
      this.push = (pcm16, duration, sampleRate, channels) => {
        this.pushLog.push({ bytes: pcm16.length, duration, sampleRate, channels });
      };
      this.clear = () => {};
      this.duck = () => {};
      this.unduck = () => {};
      // Simulate playout activity: active while pushed chunks are pending.
      this.getState = () => ({
        scheduledSources: this.pushLog.length,
        jitterBuffer: { depth: this.pushLog.length },
      });
    }
  }

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    chrome,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    RegExp,
    Error,
    Uint8Array,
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

  const controller = sandbox.window.__aakashvani;
  return { sandbox, controller, ttsLog, streamLog, chrome, messageListeners };
}

// Build a realistic Phase-2 segment object (what TranscriptController.reconcile
// returns and SyncController.enqueue puts into the queue).
function makeSegment(tc, i = 0) {
  return tc._createSegment('Hello world test', {
    id: 'texttrack-cue1',
    text: 'Hello world test',
    startTime: 5,
    endTime: 8,
    duration: 3,
    source: 'texttrack',
    untimed: false,
    capturedAt: Date.now(),
    observedAt: Date.now(),
  }, 'stable');
}

async function run() {
  // ================================================================
  section('TDZ: processLine must not throw ReferenceError for Phase-2 segments');
  {
    const { controller } = makeSandbox();
    const tc = controller.transcriptController;
    assert(tc, 'TranscriptController attached when global is defined');

    const segment = makeSegment(tc);
    let threw = null;
    try {
      await controller.processLine(segment, controller._generation);
    } catch (e) {
      threw = e;
    }
    assertEq(threw, null, `processLine must not throw (got ${threw && threw.message})`);
  }

  // ================================================================
  section('Lifecycle: committed→translating→synthesizing→queued during processLine');
  {
    const { controller } = makeSandbox();
    const tc = controller.transcriptController;
    const segment = makeSegment(tc);

    await controller.processLine(segment, controller._generation);

    assertEq(segment.state, 'queued', 'segment reaches queued state after processLine');
    assert(segment.audioBase64, 'segment carries audio');
    assert(segment.requestId === 'req-123', 'segment carries TTS request id');
    assert(segment.translatingAt > 0, 'translating timestamp recorded');
    assert(segment.synthesizingAt > 0, 'synthesizing timestamp recorded');
    assert(segment.queuedAt > 0, 'queued timestamp recorded');
  }

  // ================================================================
  section('Provider metadata: TTS request carries resolved backend');
  {
    // Test Sarvam (non-streaming) path
    const { controller, ttsLog } = makeSandbox();
    const tc = controller.transcriptController;
    const segment = makeSegment(tc);
    await controller.processLine(segment, controller._generation);
    assertEq(ttsLog.length, 1, 'one TTS request for sarvam');
    assertEq(ttsLog[0].backend, 'sarvam', 'backend resolved from settings (sarvam)');
    
    // Test Piper path. Piper now routes through the SAME non-streaming
    // TTS_ONLY → TimelineScheduler path as Sarvam (the streaming FIFO caused
    // double-voice overlap), so it issues TTS_ONLY with backend=piper.
    const { controller: controller2, ttsLog: ttsLog2, streamLog } = makeSandboxWithPiper();
    const tc2 = controller2.transcriptController;
    const segment2 = makeSegment(tc2);
    await controller2.processLine(segment2, controller2._generation);
    assertEq(ttsLog2.length, 1, 'one TTS_ONLY request for piper');
    assertEq(ttsLog2[0].backend, 'piper', 'backend resolved from settings (piper)');
    assertEq(streamLog.length, 0, 'no TTS_STREAM request (Piper no longer streams)');
  }

  // ================================================================
  section('markPlaying + scheduler→markCompleted wiring');
  {
    const { controller } = makeSandbox();
    const tc = controller.transcriptController;
    const segment = makeSegment(tc);

    // Simulate full pipeline: queue a segment and run one pump cycle
    controller.queue.push(segment);
    controller.video = null;           // scheduler.tick no-ops safely
    controller.pumpPipeline();

    // Wait for the pipeline promise (translate + tts are async)
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Translating must have been marked by processLine (no TDZ throw here —
    // the async catch would otherwise drop it)
    assert(segment.state !== 'committed', 'segment advanced past committed');

    // The scheduler received the audio segment; simulate playback completion
    // via the onSegmentCompleted hook.
    assert(typeof controller.scheduler.onSegmentCompleted === 'function',
      'scheduler.onSegmentCompleted wired to transcript lifecycle');

    // Drive the hook with the scheduler segment shape
    const schedSeg = { caption: segment };
    controller.scheduler.onSegmentCompleted(schedSeg);
    assertEq(segment.state, 'completed', 'transcript segment marked completed by scheduler hook');
  }

  // ================================================================
  section('flush() resets TranscriptController (seek/video navigation)');
  {
    const { controller } = makeSandbox();
    const tc = controller.transcriptController;
    const segment = makeSegment(tc);
    tc.committedPrefix = 'Old caption before seek';
    tc.uncommitted = 'pending text';
    tc._recentSig.set('1|Old caption before seek', Date.now());

    controller.flush();

    assertEq(tc.committedPrefix, '', 'committedPrefix cleared on flush');
    assertEq(tc.uncommitted, '', 'uncommitted cleared on flush');
    assertEq(tc.segments.length, 0, 'segments cleared on flush');
    assertEq(tc._recentSig.size, 0, 'repeat signatures cleared on flush');
  }

  // ================================================================
  section('Legacy captions (no seq, string) still flow through processLine untouched');
  {
    const { controller, ttsLog } = makeSandbox();
    // Legacy path enqueues plain string captions — must not blow up and must
    // not touch transcripts
    const result = await controller.processLine('plain text line', controller._generation);
    assert(result && result.audioBase64, 'legacy string caption still produces audio');
    assertEq(ttsLog.length, 1, 'TTS requested for legacy caption');
  }

  // ================================================================
  section('Double-voice regression: Sarvam audio plays ONLY via TimelineScheduler');
  {
    // Bug history: processLine() pushed Sarvam audio into AudioPlayoutNode AND
    // returned audioBase64, which pumpPipeline() gave to scheduler.addSegment().
    // AudioPlayoutNode schedules pushed chunks immediately (jitterReady() is true
    // at depth >= 1), so the same dub was played twice — "double voice".
    const { controller } = makeSandbox();
    const tc = controller.transcriptController;
    const segment = makeSegment(tc);

    const result = await controller.processLine(segment, controller._generation);
    assert(result && result.audioBase64, 'Sarvam processLine returns audioBase64');
    assertEq(controller._playout.pushLog.length, 0,
      'Sarvam audio must NOT be pushed to AudioPlayoutNode (would double-play)');

    // The scheduler path must still receive the audio exactly once.
    // (Fresh controller so the pipeline runs the caption once, not twice.)
    const { controller: c2 } = makeSandbox();
    const tc2 = c2.transcriptController;
    const segment2 = makeSegment(tc2);
    c2.queue.push(segment2);
    c2.video = null; // scheduler.tick no-ops safely
    c2.pumpPipeline();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assertEq(c2.scheduler.segments.length, 1,
      'Sarvam audio handed to TimelineScheduler exactly once (single playback path)');
    assertEq(c2._playout.pushLog.length, 0,
      'AudioPlayoutNode still untouched after pumpPipeline');
  }

  // ================================================================
  section('Double-voice regression: Piper streaming chunks DO play via AudioPlayoutNode');
  {
    // Guard against over-correction: the TTS_STREAM_CHUNK handler (retained for
    // compatibility; Piper no longer dispatches streams — see processLine) must
    // still push each chunk to AudioPlayoutNode exactly once.
    const { controller, messageListeners } = makeSandboxWithPiper();
    assert(messageListeners.length > 0, 'message listener registered by SyncController');

    const chunk = { type: 'TTS_STREAM_CHUNK', pcm16: [1, 2, 3, 4], sampleRate: 22050, channels: 1 };
    for (const fn of messageListeners) fn(chunk);

    assertEq(controller._playout.pushLog.length, 1,
      'Piper streaming chunk pushed to AudioPlayoutNode exactly once');
    assertEq(controller._playout.pushLog[0].sampleRate, 22050, 'chunk sampleRate passed through');
    assertEq(controller._playout.pushLog[0].channels, 1, 'chunk channels passed through');
  }

  // ================================================================
  section('Double-voice regression: original video ducked during Piper streaming');
  {
    // Bug: ducking was triggered after `await TTS_STREAM` resolves — but that
    // await resolves AFTER the stream ends (chunks + TTS_STREAM_END arrive
    // first), so the original video stayed at full volume while the dub played.
    // Now ducking is driven by AudioPlayoutNode playback activity on each chunk.
    const { controller, messageListeners } = makeSandboxWithPiper();
    const video = { volume: 1 };
    controller.video = video;
    controller.scheduler.video = video;

    // Chunk arrives -> playout becomes active -> original must duck.
    for (const fn of messageListeners) {
      fn({ type: 'TTS_STREAM_CHUNK', pcm16: [1, 2, 3, 4], sampleRate: 22050, channels: 1 });
    }
    assert(video.volume < 1, `original video ducked during streaming (got volume=${video.volume})`);

    // processLine (Piper) must NOT itself have ducked before any chunk arrived.
    // (Covered indirectly: ducking only happens after a chunk is pushed.)

    // Playout drains -> restore original volume.
    controller._playout.pushLog.length = 0;
    for (const fn of messageListeners) {
      fn({ type: 'TTS_STREAM_END', totalDuration: 1.2, chunkCount: 1 });
    }
    assertEq(video.volume, 1, 'original video volume restored after playout drains');
  }

  console.log(`\n${'='.repeat(60)}`);
  console.log(`PROCESSLINE LIFECYCLE: ${_pass} passed, ${_fail} failed`);
  console.log(`${'='.repeat(60)}`);
  process.exit(_fail > 0 ? 1 : 0);
}

run().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
