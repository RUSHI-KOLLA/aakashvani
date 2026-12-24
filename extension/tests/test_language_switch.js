// AakashVani language-switch regression tests.
// Verifies that changing the target language in the popup actually updates
// SyncController.settings.language and that subsequent translation/TTS calls
// use the new language (both local and cloud paths share this setting).
//
// Run: node extension/tests/test_language_switch.js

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

function makeSandbox(initialLanguage = 'te-IN') {
  const translateLog = [];
  const ttsLog = [];
  const changeListeners = [];

  const chrome = {
    runtime: {
      onMessage: { addListener() {} },
      sendMessage(msg) {
        if (msg.type === 'TRANSLATE') {
          translateLog.push({ text: msg.text, language: msg.language, mode: msg.mode });
          return Promise.resolve({ ok: true, translated: `T:${msg.text}` });
        }
        if (msg.type === 'TTS_ONLY') {
          ttsLog.push({ text: msg.text, language: msg.language, backend: msg.backend });
          return Promise.resolve({
            ok: true,
            audio: Buffer.from('RIFF-mock-audio').toString('base64'),
            duration_seconds: 2.5,
            request_id: 'req-123',
          });
        }
        return Promise.resolve({ ok: false, error: `unknown ${msg.type}` });
      },
    },
    storage: {
      local: {
        get(_keys, cb) { cb({ mode: 'auto', language: initialLanguage, ttsBackend: 'piper', ducking: 10 }); },
      },
      onChanged: { addListener(fn) { changeListeners.push(fn); } },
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
      this.push = () => {};
      this.clear = () => {};
      this.duck = () => {};
      this.unduck = () => {};
      this.getState = () => ({ scheduledSources: 0, jitterBuffer: { depth: 0 } });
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
  return { sandbox, controller, translateLog, ttsLog, changeListeners };
}

async function testInitialLanguageFromStorage() {
  section('Initial language is read from storage on construction');
  const env = makeSandbox('kn-IN');
  await new Promise(r => setTimeout(r, 0));
  assertEq(env.controller.settings.language, 'kn-IN', 'settings.language initialized from storage');

  await env.controller.processLine({
    id: 'cap-0', text: 'hello initial', startTime: 1, endTime: 2, seq: 0,
  });
  assertEq(env.translateLog[0].language, 'kn-IN', 'initial translation uses kn-IN');
  assertEq(env.ttsLog[0].language, 'kn-IN', 'initial TTS uses kn-IN');
}

async function testLanguageChangeUpdatesSetting() {
  section('Language change updates settings.language');
  const env = makeSandbox('te-IN');
  assertEq(env.controller.settings.language, 'te-IN', 'initial language is te-IN');

  assertEq(env.changeListeners.length, 1, 'storage.onChanged listener registered');
  env.changeListeners[0]({ language: { oldValue: 'te-IN', newValue: 'hi-IN' } });

  assertEq(env.controller.settings.language, 'hi-IN', 'settings.language updated to hi-IN');
  assertEq(env.controller.scheduler._targetLanguage, 'hi-IN', 'scheduler target language updated');
}

async function testProcessLineUsesNewLanguage() {
  section('processLine uses the new language for translation and TTS');
  const env = makeSandbox('te-IN');
  env.changeListeners[0]({ language: { oldValue: 'te-IN', newValue: 'ta-IN' } });

  await env.controller.processLine({
    id: 'cap-1',
    text: 'hello world',
    startTime: 1,
    endTime: 2,
    seq: 0,
  });

  assertEq(env.translateLog.length, 1, 'one translation request');
  assertEq(env.translateLog[0].language, 'ta-IN', 'translation uses ta-IN');
  assertEq(env.ttsLog.length, 1, 'one TTS request');
  assertEq(env.ttsLog[0].language, 'ta-IN', 'TTS uses ta-IN');
}

async function testCloudModeUsesNewLanguage() {
  section('Cloud (Sarvam) mode uses the new language');
  const env = makeSandbox('te-IN');
  env.controller.settings.ttsBackend = 'sarvam';
  env.changeListeners[0]({ language: { oldValue: 'te-IN', newValue: 'ml-IN' } });

  await env.controller.processLine({
    id: 'cap-2',
    text: 'hello cloud',
    startTime: 1,
    endTime: 2,
    seq: 0,
  });

  assertEq(env.translateLog[0].language, 'ml-IN', 'cloud translation uses ml-IN');
  assertEq(env.ttsLog[0].language, 'ml-IN', 'cloud TTS uses ml-IN');
  assertEq(env.ttsLog[0].backend, 'sarvam', 'cloud TTS backend is sarvam');
}

async function run() {
  await testInitialLanguageFromStorage();
  await testLanguageChangeUpdatesSetting();
  await testProcessLineUsesNewLanguage();
  await testCloudModeUsesNewLanguage();

  console.log(`\n${'='.repeat(60)}`);
  console.log(`LANGUAGE SWITCH TESTS: ${_pass} passed, ${_fail} failed`);
  console.log(`${'='.repeat(60)}`);
  process.exit(_fail > 0 ? 1 : 0);
}

run().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
