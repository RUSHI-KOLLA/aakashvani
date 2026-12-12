// AakashVani cloud (Sarvam) path regression tests.
// Verifies the API key and target language survive every layer:
//   SyncController.processLine -> TRANSLATE / TTS_ONLY messages
//   service_worker.synthesizeSpeech -> backend request body
//
// Run: node extension/tests/test_cloud_path.js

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

const SRC = path.join(__dirname, '..', 'src', 'popup');
const SYNC_SRC = fs.readFileSync(path.join(SRC, 'sync_controller.js'), 'utf8');
const TC_SRC = fs.readFileSync(path.join(SRC, 'transcript_controller.js'), 'utf8');
const PERSISTENT_CACHE_SRC = fs.readFileSync(path.join(SRC, 'persistent_cache.js'), 'utf8');
const SW_SRC = fs.readFileSync(path.join(SRC, 'service_worker.js'), 'utf8');

function makeSyncSandbox(settings) {
  const messages = [];
  const chrome = {
    runtime: {
      onMessage: { addListener() {} },
      sendMessage(msg) {
        messages.push(msg);
        if (msg.type === 'TRANSLATE') return Promise.resolve({ ok: true, translated: `T:${msg.text}` });
        if (msg.type === 'TTS_ONLY') {
          return Promise.resolve({
            ok: true,
            audio: Buffer.from('RIFF-mock').toString('base64'),
            duration_seconds: 2.0,
            provider: msg.backend,
          });
        }
        return Promise.resolve({ ok: false, error: `unknown ${msg.type}` });
      },
    },
    storage: {
      local: { get(_keys, cb) { cb(settings); } },
      onChanged: { addListener() {} },
    },
  };

  class MockAudio {
    constructor(url) {
      this._blobUrl = url; this.preload = 'auto'; this.preservesPitch = true;
      this.playbackRate = 1; this.currentTime = 0; this.duration = 1; this.paused = true;
      this.onended = null; this.onerror = null;
    }
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
  }
  class MockAudioPlayoutNode {
    constructor() { this.push = () => {}; this.clear = () => {}; this.duck = () => {}; this.unduck = () => {}; }
  }

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    chrome, setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Map, Set, Array, Object, String, Number, Boolean, Promise,
    RegExp, Error, Uint8Array,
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
  return { controller: sandbox.window.__aakashvani, messages };
}

function makeServiceWorkerSandbox() {
  const fetches = [];
  const chrome = {
    runtime: {
      onMessage: { addListener() {} },
      sendMessage() { return Promise.resolve(); },
      lastError: null,
    },
    storage: {
      local: {
        get(_keys, cb) {
          const value = { engineUrl: 'http://127.0.0.1:8000' };
          if (typeof cb === 'function') { cb(value); return undefined; }
          return Promise.resolve(value);
        },
      },
      onChanged: { addListener() {} },
    },
    tabs: {
      query() { return Promise.resolve([]); },
      get() { return Promise.resolve(null); },
      sendMessage() {},
    },
    offscreen: { createDocument() { return Promise.resolve(); }, closeDocument() { return Promise.resolve(); } },
  };
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    chrome,
    fetch: async (url, opts) => {
      fetches.push({ url, opts });
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          status: 'success', mode: 'sarvam', provider: 'sarvam',
          language_code: 'kn-IN', duration_seconds: 1.2,
          audio_base64: Buffer.from('RIFF-mock').toString('base64'),
        }),
        text: async () => '',
      };
    },
    AbortController,
    AbortSignal: { timeout: () => undefined },
    setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Map, Set, Array, Object, String, Number, Boolean, Promise,
    RegExp, Error, Uint8Array, URL, Blob,
    atob: (v) => Buffer.from(v, 'base64').toString('binary'),
    btoa: (v) => Buffer.from(v, 'binary').toString('base64'),
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SW_SRC, sandbox, { filename: 'service_worker.js' });
  return { sandbox, fetches };
}

async function testSyncControllerPassesKeyAndLanguage() {
  section('SyncController passes apiKey + language to TRANSLATE and TTS_ONLY');
  const env = makeSyncSandbox({
    mode: 'cloud', language: 'kn-IN', ttsBackend: 'sarvam', apiKey: 'test-key', ducking: 10,
  });
  // Let the constructor's storage callback run.
  await new Promise(r => setTimeout(r, 0));

  await env.controller.processLine({
    id: 'cap-1', text: 'hello world', startTime: 1, endTime: 2, seq: 0,
  });

  const translate = env.messages.find(m => m.type === 'TRANSLATE');
  const tts = env.messages.find(m => m.type === 'TTS_ONLY');
  assert(!!translate, 'TRANSLATE message sent');
  assert(!!tts, 'TTS_ONLY message sent');
  assertEq(translate && translate.apiKey, 'test-key', 'TRANSLATE carries apiKey');
  assertEq(translate && translate.language, 'kn-IN', 'TRANSLATE carries kn-IN');
  assertEq(translate && translate.mode, 'cloud', 'TRANSLATE carries cloud mode');
  assertEq(tts && tts.apiKey, 'test-key', 'TTS_ONLY carries apiKey');
  assertEq(tts && tts.language, 'kn-IN', 'TTS_ONLY carries kn-IN');
  assertEq(tts && tts.backend, 'sarvam', 'TTS_ONLY carries sarvam backend');
}

async function testServiceWorkerSendsKeyToSarvam() {
  section('service_worker.synthesizeSpeech sends sarvam_api_key + kn-IN');
  const env = makeServiceWorkerSandbox();
  const result = await env.sandbox.synthesizeSpeech('ನಮಸ್ಕಾರ', 'kn-IN', 'sarvam', 'test-key');
  assertEq(result.mode, 'sarvam', 'response mode is sarvam');
  assertEq(env.fetches.length, 1, 'one backend request');
  const { url, opts } = env.fetches[0];
  assert(url.endsWith('/api/v1/tts'), `Sarvam path is /api/v1/tts (got ${url})`);
  const body = JSON.parse(opts.body);
  assertEq(body.target_lang, 'kn-IN', 'request target_lang is kn-IN');
  assertEq(body.sarvam_api_key, 'test-key', 'request carries sarvam_api_key');
}

async function testServiceWorkerRoutesKannadaLocalToIndic() {
  section('service_worker routes local Kannada to /api/v1/tts/indic');
  const env = makeServiceWorkerSandbox();
  await env.sandbox.synthesizeSpeech('ನಮಸ್ಕಾರ', 'kn-IN', 'piper', '');
  const { url, opts } = env.fetches[0];
  assert(url.endsWith('/api/v1/tts/indic'), `local Kannada path is /api/v1/tts/indic (got ${url})`);
  const body = JSON.parse(opts.body);
  assertEq(body.target_lang, 'kn-IN', 'indic request target_lang is kn-IN');
  assert(!('sarvam_api_key' in body), 'indic request does not carry a Sarvam key');
}

async function run() {
  await testSyncControllerPassesKeyAndLanguage();
  await testServiceWorkerSendsKeyToSarvam();
  await testServiceWorkerRoutesKannadaLocalToIndic();

  console.log(`\n${'='.repeat(60)}`);
  console.log(`CLOUD PATH TESTS: ${_pass} passed, ${_fail} failed`);
  console.log(`${'='.repeat(60)}`);
  process.exit(_fail > 0 ? 1 : 0);
}

run().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
