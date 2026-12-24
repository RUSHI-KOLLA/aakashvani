// AakashVani Audio Playout Node — Invariant Tests
// Run: node extension/tests/test_audio_playout.js
// Verifies AudioPlayoutNode uses JitterBuffer, creates proper graph, and applies 30ms linear ramps.

const { JitterBuffer } = require('../src/popup/jitter_buffer.js');

// Mock AudioContext for Node.js testing
class MockAudioContext {
  constructor() {
    this.state = 'running';
    this.currentTime = 0;
    this.destination = { connect: () => {} };
    this._gainNodes = [];
    this._bufferSources = [];
    this._buffers = [];
    this._closed = false;
  }
  
  createGain() {
    const gainNode = new MockGainNode(this);
    this._gainNodes.push(gainNode);
    return gainNode;
  }
  
  createBufferSource() {
    const source = new MockBufferSourceNode(this);
    this._bufferSources.push(source);
    return source;
  }
  
  createBuffer(channels, length, sampleRate) {
    const buffer = new MockAudioBuffer(channels, length, sampleRate);
    this._buffers.push(buffer);
    return buffer;
  }
  
  close() {
    this._closed = true;
    return Promise.resolve();
  }
  
  resume() {
    this.state = 'running';
    return Promise.resolve();
  }
  
  // Test helpers
  getGainNodes() { return this._gainNodes; }
  getBufferSources() { return this._bufferSources; }
  getBuffers() { return this._buffers; }
  isClosed() { return this._closed; }
}

class MockGainNode {
  constructor(context) {
    this.context = context;
    this.gain = new MockAudioParam();
    this._connectedTo = null;
  }
  
  connect(destination) {
    this._connectedTo = destination;
  }
  
  disconnect() {
    this._connectedTo = null;
  }
}

class MockAudioParam {
  constructor() {
    this.value = 1.0;
    this._scheduledValues = [];
    this._cancelTime = 0;
  }
  
  setValueAtTime(value, time) {
    this._scheduledValues.push({ type: 'setValueAtTime', value, time });
    this.value = value;
  }
  
  linearRampToValueAtTime(value, time) {
    this._scheduledValues.push({ type: 'linearRampToValueAtTime', value, time });
    this.value = value;
  }
  
  cancelScheduledValues(time) {
    this._cancelTime = time;
    this._scheduledValues = this._scheduledValues.filter(v => v.time < time);
  }
  
  // Test helpers
  getScheduledValues() { return this._scheduledValues; }
  getCancelTime() { return this._cancelTime; }
  hasLinearRamp() { return this._scheduledValues.some(v => v.type === 'linearRampToValueAtTime'); }
}

class MockBufferSourceNode {
  constructor(context) {
    this.context = context;
    this.buffer = null;
    this.playbackRate = new MockAudioParam();
    this._connectedTo = null;
    this._startTime = null;
    this._onended = null;
  }
  
  connect(destination) {
    this._connectedTo = destination;
  }
  
  disconnect() {
    this._connectedTo = null;
  }
  
  start(when) {
    this._startTime = when;
    // Simulate immediate end for testing
    if (this._onended) {
      setTimeout(() => this._onended(), 0);
    }
  }
  
  stop() {
    // no-op
  }
  
  get onended() { return this._onended; }
  set onended(fn) { this._onended = fn; }
  
  // Test helpers
  getConnectedTo() { return this._connectedTo; }
  getStartTime() { return this._startTime; }
}

class MockAudioBuffer {
  constructor(channels, length, sampleRate) {
    this.numberOfChannels = channels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.duration = length / sampleRate;
    this._channelData = [];
    for (let i = 0; i < channels; i++) {
      this._channelData.push(new Float32Array(length));
    }
  }
  
  getChannelData(channel) {
    return this._channelData[channel];
  }
}

// Inject mocks into global for the module
global.AudioContext = MockAudioContext;
global.webkitAudioContext = MockAudioContext;

// Now load the AudioPlayoutNode
const { AudioPlayoutNode } = require('../src/popup/audio_playout.js');

// Helper: create a dummy PCM16 chunk
function makeChunk(duration = 0.1, sampleRate = 16000, channels = 1) {
  const samples = Math.round(duration * sampleRate * channels);
  return new Uint8Array(samples * 2); // 16-bit = 2 bytes per sample
}

let _pass = 0;
let _fail = 0;
let _total = 0;

function assert(cond, msg) {
  _total++;
  if (!cond) { _fail++; console.error(`  FAIL [${_total}]: ${msg}`); }
  else { _pass++; }
}

function assertEq(a, b, msg) {
  _total++;
  if (a !== b) { _fail++; console.error(`  FAIL [${_total}]: ${msg} — got ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`); }
  else { _pass++; }
}

function assertClose(a, b, eps, msg) {
  _total++;
  if (Math.abs(a - b) > eps) { _fail++; console.error(`  FAIL [${_total}]: ${msg} — got ${a}, expected ${b} (±${eps})`); }
  else { _pass++; }
}

function section(name) { console.log(`\n=== ${name} ===`); }

// ============================================================
// TEST 1: AudioPlayoutNode creates correct graph structure
// ============================================================
section('TEST-1: AudioPlayoutNode creates correct graph (BufferSource → GainNode → Destination)');
{
  const audioContext = new MockAudioContext();
  const playout = new AudioPlayoutNode({ audioContext });
  
  // Verify AudioContext created
  assert(audioContext instanceof MockAudioContext, 'AudioContext created');
  
  // Verify GainNode created and connected to destination
  const gainNodes = audioContext.getGainNodes();
  assertEq(gainNodes.length, 1, 'exactly one GainNode created');
  
  const gainNode = gainNodes[0];
  assert(gainNode._connectedTo === audioContext.destination, 'GainNode connected to destination');
  
  // Verify default gain value
  assertClose(gainNode.gain.value, 1.0, 1e-9, 'default gain = 1.0');
  
  console.log('TEST-1: PASS');
}

// ============================================================
// TEST-2: push() feeds JitterBuffer and triggers scheduling when ready
// ============================================================
section('TEST-2: push() feeds internal JitterBuffer and triggers scheduling');
{
  const audioContext = new MockAudioContext();
  const playout = new AudioPlayoutNode({ audioContext });
  
  const pcm16 = makeChunk(0.1, 16000);
  playout.push(pcm16, 0.1, 16000);
  
  // With default cushion=1, the chunk should be scheduled immediately
  // Verify by checking that a source was created
  const sources = audioContext.getBufferSources();
  assertEq(sources.length, 1, 'BufferSource scheduled after push (jitterReady triggered)');
  
  // JitterBuffer should be drained after scheduling
  const jitterBuffer = playout.getJitterBuffer();
  assertEq(jitterBuffer.getDepth(), 0, 'JitterBuffer drained after scheduling');
  
  console.log('TEST-2: PASS');
}

// ============================================================
// TEST-3: Scheduling uses JitterBuffer's nextDue and scaling
// ============================================================
section('TEST-3: Scheduling uses JitterBuffer nextDue cursor and scaling factor');
{
  const audioContext = new MockAudioContext();
  const playout = new AudioPlayoutNode({ audioContext });
  
  // Push enough chunks to trigger jitterReady (cushion=1 by default)
  playout.push(makeChunk(0.1), 0.1, 16000);
  
  // Should have scheduled a source
  const sources = audioContext.getBufferSources();
  assertEq(sources.length, 1, 'one BufferSource scheduled');
  
  const source = sources[0];
  
  // Verify source connected to GainNode (not directly to destination)
  const gainNodes = audioContext.getGainNodes();
  assert(source.getConnectedTo() === gainNodes[0], 'BufferSource connected to GainNode');
  
  // Verify playbackRate.setValueAtTime called with scaling factor
  const rateParam = source.playbackRate;
  const scheduledValues = rateParam.getScheduledValues();
  assert(scheduledValues.some(v => v.type === 'setValueAtTime'), 'playbackRate.setValueAtTime called');
  
  console.log('TEST-3: PASS');
}

// ============================================================
// TEST-4: 30ms linear ramp at chunk onset (pop prevention)
// ============================================================
section('TEST-4: 30ms linearRampToValueAtTime at chunk onset');
{
  const audioContext = new MockAudioContext();
  const playout = new AudioPlayoutNode({ audioContext, rampDurationMs: 30 });
  
  // Push chunk to trigger scheduling
  playout.push(makeChunk(0.1), 0.1, 16000);
  
  const gainNodes = audioContext.getGainNodes();
  const gainParam = gainNodes[0].gain;
  const scheduledValues = gainParam.getScheduledValues();
  
  // Should have setValueAtTime(0, startTime) then linearRampToValueAtTime(target, startTime + 0.03)
  const setValueCalls = scheduledValues.filter(v => v.type === 'setValueAtTime');
  const rampCalls = scheduledValues.filter(v => v.type === 'linearRampToValueAtTime');
  
  assert(setValueCalls.length > 0, 'setValueAtTime called for ramp start');
  assert(rampCalls.length > 0, 'linearRampToValueAtTime called for onset ramp');
  
  // Verify ramp duration is 30ms
  const firstSetValue = setValueCalls[0];
  const firstRamp = rampCalls[0];
  const rampDuration = firstRamp.time - firstSetValue.time;
  assertClose(rampDuration, 0.03, 1e-6, `ramp duration = 30ms (got ${(rampDuration * 1000).toFixed(1)}ms)`);
  
  console.log('TEST-4: PASS');
}

// ============================================================
// TEST-5: duck() uses 30ms linear ramp, not volume step
// ============================================================
section('TEST-5: duck(level) uses 30ms linearRampToValueAtTime');
{
  const audioContext = new MockAudioContext();
  const playout = new AudioPlayoutNode({ audioContext, rampDurationMs: 30 });
  
  // Initial state
  const gainNodes = audioContext.getGainNodes();
  const gainParam = gainNodes[0].gain;
  
  // Duck to 0.1 at current time
  playout.duck(0.1, audioContext.currentTime);
  
  const scheduledValues = gainParam.getScheduledValues();
  const rampCalls = scheduledValues.filter(v => v.type === 'linearRampToValueAtTime');
  
  assert(rampCalls.length > 0, 'linearRampToValueAtTime called for duck');
  
  // Verify ramp targets duck level * defaultGain
  const rampCall = rampCalls[0];
  assertClose(rampCall.value, 0.1, 1e-9, `ramp targets duck level 0.1 (got ${rampCall.value})`);
  
  // Verify ramp duration is 30ms from current time
  const setValueCalls = scheduledValues.filter(v => v.type === 'setValueAtTime');
  const setValueTime = setValueCalls[setValueCalls.length - 1].time;
  const rampDuration = rampCall.time - setValueTime;
  assertClose(rampDuration, 0.03, 1e-6, `duck ramp duration = 30ms (got ${(rampDuration * 1000).toFixed(1)}ms)`);
  
  console.log('TEST-5: PASS');
}

// ============================================================
// TEST-6: unduck() restores with 30ms linear ramp
// ============================================================
section('TEST-6: unduck() restores gain with 30ms linearRampToValueAtTime');
{
  const audioContext = new MockAudioContext();
  const playout = new AudioPlayoutNode({ audioContext, rampDurationMs: 30 });
  
  const gainNodes = audioContext.getGainNodes();
  const gainParam = gainNodes[0].gain;
  
  // First duck
  playout.duck(0.2, audioContext.currentTime);
  
  // Then unduck
  playout.unduck(audioContext.currentTime + 0.1);
  
  const scheduledValues = gainParam.getScheduledValues();
  const rampCalls = scheduledValues.filter(v => v.type === 'linearRampToValueAtTime');
  
  // Should have at least 2 ramps (duck + unduck)
  assert(rampCalls.length >= 2, 'linearRampToValueAtTime called for unduck');
  
  // Last ramp should target 1.0 (default gain)
  const lastRamp = rampCalls[rampCalls.length - 1];
  assertClose(lastRamp.value, 1.0, 1e-9, `unduck ramp targets 1.0 (got ${lastRamp.value})`);
  
  console.log('TEST-6: PASS');
}

// ============================================================
// TEST-7: JitterBuffer scaling applied to playbackRate
// ============================================================
section('TEST-7: Adaptive time-stretch via playbackRate.setValueAtTime');
{
  const audioContext = new MockAudioContext();
  const playout = new AudioPlayoutNode({ audioContext });
  
  // Test that playbackRate is set with the scaling factor from JitterBuffer
  // We'll check the first scheduled source's playbackRate
  playout.push(makeChunk(0.1), 0.1, 16000);
  
  const sources = audioContext.getBufferSources();
  assert(sources.length > 0, 'source scheduled');
  
  const source = sources[0];
  const rateValues = source.playbackRate.getScheduledValues();
  const setValueCalls = rateValues.filter(v => v.type === 'setValueAtTime');
  
  assert(setValueCalls.length > 0, 'playbackRate.setValueAtTime called');
  
  // The scaling factor should be whatever JitterBuffer returned at push time
  // At depth=1 (first push), scaling = 1.04
  const scaling = setValueCalls[0].value;
  assertClose(scaling, 1.04, 0.01, `playbackRate scaling = 1.04 at depth=1 (got ${scaling.toFixed(2)})`);
  
  console.log('TEST-7: PASS');
}

// ============================================================
// TEST-8: Clear resets state and ramps gain down
// ============================================================
section('TEST-8: clear() resets JitterBuffer and ramps gain');
{
  const audioContext = new MockAudioContext();
  const playout = new AudioPlayoutNode({ audioContext, rampDurationMs: 30 });
  
  // Push and schedule
  playout.push(makeChunk(0.1), 0.1, 16000);
  
  // Clear
  playout.clear();
  
  const jitterBuffer = playout.getJitterBuffer();
  assertEq(jitterBuffer.getDepth(), 0, 'JitterBuffer cleared');
  
  const gainNodes = audioContext.getGainNodes();
  const gainParam = gainNodes[0].gain;
  const scheduledValues = gainParam.getScheduledValues();
  const rampCalls = scheduledValues.filter(v => v.type === 'linearRampToValueAtTime');
  
  // Should have ramp to default gain
  const lastRamp = rampCalls[rampCalls.length - 1];
  assertClose(lastRamp.value, 1.0, 1e-9, 'clear() ramps gain to default 1.0');
  
  console.log('TEST-8: PASS');
}

// ============================================================
// TEST-9: getState() returns observability snapshot
// ============================================================
section('TEST-9: getState() returns comprehensive state');
{
  const audioContext = new MockAudioContext();
  const playout = new AudioPlayoutNode({ audioContext });
  
  playout.push(makeChunk(0.1), 0.1, 16000);
  
  const state = playout.getState();
  
  assert(typeof state.audioContextState === 'string', 'state has audioContextState');
  assert(typeof state.gainValue === 'number', 'state has gainValue');
  assert(typeof state.defaultGain === 'number', 'state has defaultGain');
  assert(typeof state.duckLevel === 'number', 'state has duckLevel');
  assert(typeof state.isDucking === 'boolean', 'state has isDucking');
  assert(typeof state.rampDurationMs === 'number', 'state has rampDurationMs');
  assert(state.jitterBuffer && typeof state.jitterBuffer.depth === 'number', 'state has jitterBuffer snapshot');
  assert(typeof state.scheduledSources === 'number', 'state has scheduledSources count');
  
  console.log('TEST-9: PASS');
}

// ============================================================
// TEST-10: Stereo (2-channel) PCM16 handling
// ============================================================
section('TEST-10: Stereo PCM16 creates 2-channel AudioBuffer');
{
  const audioContext = new MockAudioContext();
  const playout = new AudioPlayoutNode({ audioContext });
  
  // Push stereo chunk
  playout.push(makeChunk(0.1, 16000, 2), 0.1, 16000, 2);
  
  const buffers = audioContext.getBuffers();
  assertEq(buffers.length, 1, 'one AudioBuffer created');
  assertEq(buffers[0].numberOfChannels, 2, 'AudioBuffer has 2 channels');
  
  console.log('TEST-10: PASS');
}

// ============================================================
// TEST-11: Input validation
// ============================================================
section('TEST-11: Input validation in push()');
{
  const audioContext = new MockAudioContext();
  const playout = new AudioPlayoutNode({ audioContext });
  
  // Invalid pcm16
  try { playout.push('not uint8array', 0.1, 16000); assert(false, 'should throw'); }
  catch (e) { assert(e instanceof TypeError, 'throws TypeError for non-Uint8Array pcm16'); }
  
  // Invalid duration
  try { playout.push(makeChunk(), -0.1, 16000); assert(false, 'should throw'); }
  catch (e) { assert(e instanceof TypeError, 'throws TypeError for negative duration'); }
  
  // Invalid sampleRate
  try { playout.push(makeChunk()), 0.1, -16000; assert(false, 'should throw'); }
  catch (e) { assert(e instanceof TypeError, 'throws TypeError for negative sampleRate'); }
  
  // Invalid channels
  try { playout.push(makeChunk()), 0.1, 16000, 3; assert(false, 'should throw'); }
  catch (e) { assert(e instanceof TypeError, 'throws TypeError for invalid channels'); }
  
  console.log('TEST-11: PASS');
}

// ============================================================
// TEST-12: close() cleans up AudioContext
// ============================================================
section('TEST-12: close() closes AudioContext and cleans up');
(async () => {
  // Owned context: close() must close it.
  const playout = new AudioPlayoutNode();
  playout.push(makeChunk(0.1), 0.1, 16000);

  // Close should return a promise
  const closePromise = playout.close();
  assert(closePromise instanceof Promise, 'close() returns Promise');
  await closePromise;
  assert(playout._audioContext.isClosed(), 'owned AudioContext closed');

  // External context: close() must NOT close a context it does not own.
  const external = new MockAudioContext();
  const playout2 = new AudioPlayoutNode({ audioContext: external });
  await playout2.close();
  assert(!external.isClosed(), 'external AudioContext left open');

  console.log('TEST-12: PASS');

  // ============================================================
  // Summary
  // ============================================================
  console.log(`\n${'='.repeat(60)}`);
  console.log(`AUDIO PLAYOUT TESTS: ${_pass} passed, ${_fail} failed out of ${_total} checks`);
  console.log(`${'='.repeat(60)}`);

  if (_fail > 0) {
    process.exit(1);
  }
})();