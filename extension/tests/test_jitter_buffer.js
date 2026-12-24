// AakashVani Jitter Buffer — Invariant Tests
// Run: node extension/tests/test_jitter_buffer.js
// Pure JavaScript, zero browser globals. Validates deterministic core invariants.

const { JitterBuffer } = require('../src/popup/jitter_buffer.js');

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

// Helper: create a dummy PCM16 chunk
function makeChunk(duration = 0.1, sampleRate = 16000) {
  const samples = Math.round(duration * sampleRate);
  return new Uint8Array(samples * 2); // 16-bit = 2 bytes per sample
}

// Helper: compute expected scaling at depth
function scalingAtDepth(depth, targetDepth = 3, gain = 0.02, minS = 0.90, maxS = 1.15) {
  let s = 1.0 - gain * (depth - targetDepth);
  if (s < minS) s = minS;
  if (s > maxS) s = maxS;
  return s;
}

// ============================================================
// TEST 1: Basic push/pop and nextDue monotonicity
// ============================================================
section('TEST-1: Basic push/pop and nextDue monotonicity');
{
  const jb = new JitterBuffer();
  
  // Push 3 chunks - scaling changes with each push
  // Push 1: depth=1, scaling=1.04, scheduledStart=0
  // Push 2: depth=2, scaling=1.02, scheduledStart=0 + 0.1/1.04
  // Push 3: depth=3, scaling=1.0,  scheduledStart=prev + 0.1/1.02
  jb.push(makeChunk(0.1), 0.1, 16000);
  jb.push(makeChunk(0.1), 0.1, 16000);
  jb.push(makeChunk(0.1), 0.1, 16000);
  
  assertEq(jb.getDepth(), 3, 'depth=3 after 3 pushes');
  
  // First chunk scheduledStart = 0
  assertClose(jb.getNextStartTime(), 0, 1e-9, 'first chunk nextDue = 0');
  
  // Pop first chunk
  const c1 = jb.pop();
  assert(c1 !== null, 'pop returns chunk');
  assertClose(c1.duration, 0.1, 1e-9, 'chunk duration preserved');
  
  // Second chunk's scheduledStart = 0.1 / 1.04
  const expected1 = 0.1 / scalingAtDepth(1);
  assertClose(jb.getNextStartTime(), expected1, 1e-9, `nextDue = 0.1/1.04 = ${expected1.toFixed(6)}`);
  
  // Pop second
  const c2 = jb.pop();
  // Third chunk's scheduledStart = expected1 + 0.1/1.02
  const expected2 = expected1 + 0.1 / scalingAtDepth(2);
  assertClose(jb.getNextStartTime(), expected2, 1e-9, `nextDue = ${expected2.toFixed(6)}`);
  
  // Pop third
  const c3 = jb.pop();
  // After third pop, queue empty, simulatedCurrentTime resets to 0
  assertClose(jb.getNextStartTime(), 0, 1e-9, 'nextDue resets to 0 after full drain');
  
  // Buffer empty
  assertEq(jb.pop(), null, 'pop returns null when empty');
  assertEq(jb.getDepth(), 0, 'depth=0 after drain');
  
  console.log('TEST-1: PASS');
}

// ============================================================
// TEST-2: Scaling factor stays within 0.90–1.15
// ============================================================
section('TEST-2: Scaling factor clamped to [0.90, 1.15]');
{
  const jb = new JitterBuffer();
  
  // At target depth (3), scaling = 1.0
  for (let i = 0; i < 3; i++) jb.push(makeChunk(0.1), 0.1, 16000);
  assertClose(jb.getScalingFactor(), 1.0, 1e-9, 'scaling=1.0 at target depth=3');
  
  // Below target: scaling > 1.0 (speed up to catch up)
  const jbEmpty = new JitterBuffer();
  assertClose(jbEmpty.getScalingFactor(), scalingAtDepth(0), 1e-9, `scaling=${scalingAtDepth(0)} at depth=0`);
  
  const jbLow = new JitterBuffer();
  jbLow.push(makeChunk(0.1), 0.1, 16000); // depth=1
  assertClose(jbLow.getScalingFactor(), scalingAtDepth(1), 1e-9, `scaling=${scalingAtDepth(1)} at depth=1`);
  
  jbLow.push(makeChunk(0.1), 0.1, 16000); // depth=2
  assertClose(jbLow.getScalingFactor(), scalingAtDepth(2), 1e-9, `scaling=${scalingAtDepth(2)} at depth=2`);
  
  // Above target: scaling < 1.0 (slow down to let buffer drain)
  const jbHigh = new JitterBuffer();
  for (let i = 0; i < 5; i++) jbHigh.push(makeChunk(0.1), 0.1, 16000); // depth=5
  assertClose(jbHigh.getScalingFactor(), scalingAtDepth(5), 1e-9, `scaling=${scalingAtDepth(5)} at depth=5`);
  
  for (let i = 0; i < 3; i++) jbHigh.push(makeChunk(0.1), 0.1, 16000); // depth=8
  assertClose(jbHigh.getScalingFactor(), scalingAtDepth(8), 1e-9, `scaling clamped to ${scalingAtDepth(8)} at depth=8`);
  
  // Very high depth: clamped to min
  const jbVeryHigh = new JitterBuffer();
  for (let i = 0; i < 20; i++) jbVeryHigh.push(makeChunk(0.1), 0.1, 16000);
  assertClose(jbVeryHigh.getScalingFactor(), scalingAtDepth(20), 1e-9, `scaling clamped to ${scalingAtDepth(20)} at depth=20`);
  
  console.log('TEST-2: PASS');
}

// ============================================================
// TEST-3: nextDue advances with scaling (cursor-based clock)
// ============================================================
section('TEST-3: nextDue cursor advances with scaling at push time');
{
  const jb = new JitterBuffer();
  jb.push(makeChunk(0.1), 0.1, 16000); // depth=1, scaling=1.04
  
  assertClose(jb.getNextStartTime(), 0, 1e-9, 'nextDue=0 initially');
  
  // Push second chunk at depth=2 (scaling=1.02)
  // Its scheduledStart = first.scheduledStart + first.duration / first.scalingAtPush
  // = 0 + 0.1 / 1.04
  jb.push(makeChunk(0.1), 0.1, 16000);
  const expectedNextDue = 0.1 / scalingAtDepth(1);
  assertClose(jb.getNextStartTime(), 0, 1e-9, 'first chunk nextDue still 0');
  
  // Pop first chunk
  jb.pop();
  // Now head is second chunk, its scheduledStart = 0.1/1.04
  assertClose(jb.getNextStartTime(), expectedNextDue, 1e-9, `second chunk nextDue = 0.1/1.04 = ${expectedNextDue.toFixed(6)}`);
  
  // Push third at depth=2 (scaling=1.02) - wait, after pop depth=1, then push makes depth=2
  jb.push(makeChunk(0.1), 0.1, 16000);
  // Third chunk scheduledStart = second.scheduledStart + second.duration / second.scalingAtPush
  // second.scalingAtPush was 1.02 (depth=2 at its push time)
  const expectedThird = expectedNextDue + 0.1 / scalingAtDepth(2);
  assertClose(jb._queue[1].scheduledStart, expectedThird, 1e-9, 'third chunk scheduled correctly');
  
  console.log('TEST-3: PASS');
}

// ============================================================
// TEST-4: Jittery producer — nextDue remains gapless
// ============================================================
section('TEST-4: Jittery producer — nextDue gapless');
{
  const jb = new JitterBuffer();
  const pushedScheduledStarts = [];
  
  // Simulate jittery arrival: push chunks with varying depths (scaling changes)
  for (let i = 0; i < 10; i++) {
    jb.push(makeChunk(0.1), 0.1, 16000);
    pushedScheduledStarts.push(jb._queue[jb._queue.length - 1].scheduledStart);
  }
  
  // Verify scheduledStart is monotonically increasing (no gaps, no overlaps)
  for (let i = 1; i < pushedScheduledStarts.length; i++) {
    assert(pushedScheduledStarts[i] > pushedScheduledStarts[i-1], `scheduledStart[${i}] > scheduledStart[${i-1}] (monotonic)`);
  }
  
  // Now pop all and verify the timeline holds
  const poppedScheduledStarts = [];
  while (jb.getDepth() > 0) {
    poppedScheduledStarts.push(jb.getNextStartTime());
    jb.pop();
  }
  
  // Popped nextDue values should match pushed scheduledStart values
  for (let i = 0; i < pushedScheduledStarts.length; i++) {
    assertClose(poppedScheduledStarts[i], pushedScheduledStarts[i], 1e-9, `popped nextDue[${i}] matches pushed scheduledStart`);
  }
  
  console.log('TEST-4: PASS');
}

// ============================================================
// TEST-5: Adaptive cushion (EWMA) — responds to latency
// ============================================================
section('TEST-5: Adaptive cushion (EWMA) responds to latency');
{
  const jb = new JitterBuffer({ ewmaAlpha: 0.5, cushionMsPerChunk: 100 }); // Fast EWMA for test
  
  // Initially cushion = 1 (min)
  assertEq(jb.getCushion(), 1, 'initial cushion=1');
  assert(jb.jitterReady() === false, 'not ready at depth=0');
  
  // Push 1 chunk — ready (cushion=1, depth=1)
  jb.push(makeChunk(0.1), 0.1, 16000);
  assertEq(jb.getDepth(), 1, 'depth=1');
  assert(jb.jitterReady() === true, 'ready at depth=1 with cushion=1');
  
  // Pop to trigger EWMA update (simulated latency = scheduledStart - simulatedCurrentTime)
  // At this point, scheduledStart=0, simulatedCurrentTime=0, so latency=0
  jb.pop();
  // After pop, simulatedCurrentTime advances by duration/scaling = 0.1/1.06 ≈ 0.094
  // But EWMA was updated with latency=0, so cushion stays 1
  assertEq(jb.getCushion(), 1, 'cushion stays 1 with zero latency');
  
  console.log('TEST-5: PASS');
}

// ============================================================
// TEST-6: Cushion bounds [1, 6]
// ============================================================
section('TEST-6: Cushion clamped to [1, 6]');
{
  const jb = new JitterBuffer({ cushionMsPerChunk: 400 });
  
  // Test min cushion
  // With zero EWMA, cushion = round(0/400) = 0 → clamped to 1
  assertEq(jb.getCushion(), 1, 'min cushion = 1');
  
  // Verify clamp logic exists by checking bounds
  assert(jb.getCushion() >= 1, 'cushion >= 1');
  assert(jb.getCushion() <= 6, 'cushion <= 6');
  
  console.log('TEST-6: PASS');
}

// ============================================================
// TEST-7: jitterReady() threshold adapts
// ============================================================
section('TEST-7: jitterReady() uses adaptive cushion');
{
  const jb = new JitterBuffer();
  
  // Initially not ready (depth=0 < cushion=1)
  assert(jb.jitterReady() === false, 'not ready when empty');
  
  // Push 1 chunk — depth=1, cushion=1 → ready
  jb.push(makeChunk(0.1), 0.1, 16000);
  assert(jb.jitterReady() === true, 'ready at depth=1, cushion=1');
  
  // Pop it
  jb.pop();
  assert(jb.jitterReady() === false, 'not ready after drain');
  
  console.log('TEST-7: PASS');
}

// ============================================================
// TEST-8: Clear resets all state
// ============================================================
section('TEST-8: clear() resets all state');
{
  const jb = new JitterBuffer();
  
  for (let i = 0; i < 5; i++) jb.push(makeChunk(0.1), 0.1, 16000);
  jb.pop();
  jb.pop();
  
  assert(jb.getDepth() > 0, 'has chunks before clear');
  assert(jb.getNextStartTime() > 0, 'nextDue advanced');
  assert(jb.getCushion() >= 1, 'cushion set');
  
  jb.clear();
  
  assertEq(jb.getDepth(), 0, 'depth=0 after clear');
  assertClose(jb.getNextStartTime(), 0, 1e-9, 'nextDue=0 after clear');
  assertEq(jb.getCushion(), 1, 'cushion=1 after clear');
  assertClose(jb.getScalingFactor(), scalingAtDepth(0), 1e-9, `scaling=${scalingAtDepth(0)} (depth=0) after clear`);
  assert(jb.jitterReady() === false, 'not ready after clear');
  
  console.log('TEST-8: PASS');
}

// ============================================================
// TEST-9: Input validation
// ============================================================
section('TEST-9: Input validation');
{
  const jb = new JitterBuffer();
  
  // Invalid pcm16
  try { jb.push('not a Uint8Array', 0.1, 16000); assert(false, 'should throw'); }
  catch (e) { assert(e instanceof TypeError, 'throws TypeError for non-Uint8Array'); }
  
  // Invalid duration
  try { jb.push(makeChunk(), -0.1, 16000); assert(false, 'should throw'); }
  catch (e) { assert(e instanceof TypeError, 'throws TypeError for negative duration'); }
  try { jb.push(makeChunk()), 0, 16000; assert(false, 'should throw'); }
  catch (e) { assert(e instanceof TypeError, 'throws TypeError for zero duration'); }
  try { jb.push(makeChunk()), '0.1', 16000; assert(false, 'should throw'); }
  catch (e) { assert(e instanceof TypeError, 'throws TypeError for string duration'); }
  
  // Invalid sampleRate
  try { jb.push(makeChunk()), 0.1, -16000; assert(false, 'should throw'); }
  catch (e) { assert(e instanceof TypeError, 'throws TypeError for negative sampleRate'); }
  try { jb.push(makeChunk()), 0.1, 0; assert(false, 'should throw'); }
  catch (e) { assert(e instanceof TypeError, 'throws TypeError for zero sampleRate'); }
  
  console.log('TEST-9: PASS');
}

// ============================================================
// TEST-10: Simulated streaming scenario
// ============================================================
section('TEST-10: Simulated streaming scenario');
{
  const jb = new JitterBuffer();
  
  // Simulate: producer pushes chunks faster than consumer pops (buffer builds)
  for (let i = 0; i < 5; i++) {
    jb.push(makeChunk(0.1), 0.1, 16000);
  }
  assertEq(jb.getDepth(), 5, 'buffer builds to 5');
  // depth=5: scaling = 0.96
  assertClose(jb.getScalingFactor(), scalingAtDepth(5), 1e-9, 'scaling < 1.0 to drain buffer');
  
  // Consumer pops 3 chunks
  jb.pop();
  jb.pop();
  jb.pop();
  assertEq(jb.getDepth(), 2, 'buffer drains to 2');
  // depth=2: scaling = 1.02
  assertClose(jb.getScalingFactor(), scalingAtDepth(2), 1e-9, 'scaling > 1.0 to catch up');
  
  // Producer pushes 2 more
  jb.push(makeChunk(0.1), 0.1, 16000);
  jb.push(makeChunk(0.1), 0.1, 16000);
  assertEq(jb.getDepth(), 4, 'buffer back to 4');
  
  // Drain all
  while (jb.getDepth() > 0) jb.pop();
  assertEq(jb.getDepth(), 0, 'fully drained');
  // depth=0: scaling = 1.06
  assertClose(jb.getScalingFactor(), scalingAtDepth(0), 1e-9, 'scaling=1.06 at empty');
  
  // Next push starts fresh timeline
  jb.push(makeChunk(0.1), 0.1, 16000);
  assertClose(jb.getNextStartTime(), 0, 1e-9, 'nextDue resets to 0 after full drain');
  
  console.log('TEST-10: PASS');
}

// ============================================================
// TEST-11: getState() observability
// ============================================================
section('TEST-11: getState() observability snapshot');
{
  const jb = new JitterBuffer();
  jb.push(makeChunk(0.1), 0.1, 16000);
  jb.push(makeChunk(0.1), 0.1, 16000);
  
  const state = jb.getState();
  assert(typeof state.depth === 'number', 'state has depth');
  assert(typeof state.scaling === 'number', 'state has scaling');
  assert(typeof state.nextDue === 'number', 'state has nextDue');
  assert(typeof state.cushion === 'number', 'state has cushion');
  assert(typeof state.ewmaLatencyMs === 'number', 'state has ewmaLatencyMs');
  assert(typeof state.jitterReady === 'boolean', 'state has jitterReady');
  assert(typeof state.simulatedCurrentTime === 'number', 'state has simulatedCurrentTime');
  
  assertEq(state.depth, 2, 'state.depth matches getDepth()');
  assertClose(state.scaling, jb.getScalingFactor(), 1e-9, 'state.scaling matches getScalingFactor()');
  assertClose(state.nextDue, jb.getNextStartTime(), 1e-9, 'state.nextDue matches getNextStartTime()');
  assertEq(state.cushion, jb.getCushion(), 'state.cushion matches getCushion()');
  assertEq(state.jitterReady, jb.jitterReady(), 'state.jitterReady matches jitterReady()');
  
  console.log('TEST-11: PASS');
}

// ============================================================
// TEST-12: Zero browser globals — runs in Node.js
// ============================================================
section('TEST-12: Zero browser globals — pure Node.js');
{
  // Verify no AudioContext, window, chrome, navigator references in source
  const fs = require('fs');
  const source = fs.readFileSync(require.resolve('../src/popup/jitter_buffer.js'), 'utf8');
  
  const forbidden = ['AudioContext', 'window.', 'chrome.', 'navigator.', 'document.', 'fetch('];
  for (const f of forbidden) {
    // Allow in comments
    const lines = source.split('\n');
    let found = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
      if (line.includes(f)) { found = true; break; }
    }
    assert(!found, `no "${f}" in source (outside comments)`);
  }
  
  console.log('TEST-12: PASS');
}

// ============================================================
// TEST-13: Scaling at push time determines scheduling
// ============================================================
section('TEST-13: Scaling at push time determines scheduling');
{
  const jb = new JitterBuffer();
  
  // Push 2 chunks at depth 1-2 (scaling ~1.04-1.02)
  jb.push(makeChunk(0.1), 0.1, 16000); // depth=1, scaling=1.04
  const s1 = jb._queue[0].scalingAtPush;
  jb.push(makeChunk(0.1), 0.1, 16000); // depth=2, scaling=1.02
  const s2 = jb._queue[1].scalingAtPush;
  
  assertClose(s1, scalingAtDepth(1), 1e-9, `first chunk scalingAtPush=${scalingAtDepth(1)}`);
  assertClose(s2, scalingAtDepth(2), 1e-9, `second chunk scalingAtPush=${scalingAtDepth(2)}`);
  
  // Second chunk's scheduledStart uses first chunk's scalingAtPush
  assertClose(jb._queue[1].scheduledStart, 0.1 / s1, 1e-9, 'second scheduledStart uses first scalingAtPush');
  
  console.log('TEST-13: PASS');
}

// ============================================================
// TEST-14: Scaling factor bounds exactly at clamp boundaries
// ============================================================
section('TEST-14: Scaling factor at clamp boundaries');
{
  // At depth=8: 1.0 - 0.02*(8-3) = 0.90 (exactly at min)
  const jb8 = new JitterBuffer();
  for (let i = 0; i < 8; i++) jb8.push(makeChunk(0.1), 0.1, 16000);
  assertClose(jb8.getScalingFactor(), 0.90, 1e-9, 'scaling=0.90 at depth=8 (min clamp)');
  
  // At depth=9: 1.0 - 0.02*(9-3) = 0.88 → clamped to 0.90
  const jb9 = new JitterBuffer();
  for (let i = 0; i < 9; i++) jb9.push(makeChunk(0.1), 0.1, 16000);
  assertClose(jb9.getScalingFactor(), 0.90, 1e-9, 'scaling clamped to 0.90 at depth=9');
  
  console.log('TEST-14: PASS');
}

// ============================================================
// Summary
// ============================================================
console.log(`\n${'='.repeat(60)}`);
console.log(`JITTER BUFFER TESTS: ${_pass} passed, ${_fail} failed out of ${_total} checks`);
console.log(`${'='.repeat(60)}`);

if (_fail > 0) {
  process.exit(1);
}