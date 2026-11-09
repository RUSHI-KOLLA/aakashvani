// AakashVani MetricsCollector tests.
// Executes the REAL metrics_collector.js inside a deterministic VM sandbox.
// Run: node extension/tests/test_metrics.js

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const METRICS_SRC = fs.readFileSync(path.join(ROOT, 'src/popup/metrics_collector.js'), 'utf8');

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

function createMetricsEnv() {
  const logs = [];
  const sandbox = {
    console: {
      log: (...args) => logs.push(args.map(String).join(' ')),
      warn: (...args) => logs.push('WARN ' + args.map(String).join(' ')),
      error: (...args) => logs.push('ERROR ' + args.map(String).join(' ')),
    },
    Date: { now: () => Date.now() },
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
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  // Load MetricsCollector into sandbox
  vm.runInContext(METRICS_SRC, sandbox, { filename: 'metrics_collector.js' });

  const MetricsCollector = sandbox.window.MetricsCollector;
  assert(MetricsCollector, 'MetricsCollector class exported');

  return { MetricsCollector, logs };
}

async function testSlotErrorMedianP90() {
  section('slotError median/p90 computed from segment latenessMs');
  const { MetricsCollector } = createMetricsEnv();
  const collector = new MetricsCollector();

  // Record segments with various lateness values
  const latenessValues = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  for (const ms of latenessValues) {
    collector.recordSegmentPlayed({ latenessMs: ms, generation: 1 });
  }

  const report = collector.getReport();
  // nearest-rank percentile: p50 index = ceil(0.5*10)-1 = 4 -> value 50
  // p90 index = ceil(0.9*10)-1 = 8 -> value 90
  assertEq(report.slotError.median, 50, 'median of 10..100 step 10 should be 50 (nearest-rank)');
  assertEq(report.slotError.p90, 90, 'p90 of 10..100 step 10 should be 90 (nearest-rank)');

  // Test with odd number of samples
  const collector2 = new MetricsCollector();
  const latenessValues2 = [5, 15, 25, 35, 45];
  for (const ms of latenessValues2) {
    collector2.recordSegmentPlayed({ latenessMs: ms, generation: 1 });
  }
  const report2 = collector2.getReport();
  // p50 index = ceil(0.5*5)-1 = 2 -> value 25
  // p90 index = ceil(0.9*5)-1 = 4 -> value 45
  assertEq(report2.slotError.median, 25, 'median of 5,15,25,35,45 should be 25');
  assertEq(report2.slotError.p90, 45, 'p90 of 5 elements = index ceil(0.9*5)-1 = 4 -> value 45');
}

async function testRecoveryLatencyMedianP90() {
  section('recoveryLatency median/p90 from seek recovery samples');
  const { MetricsCollector } = createMetricsEnv();
  const collector = new MetricsCollector();

  const recoveryValues = [100, 200, 300, 400, 500];
  for (const ms of recoveryValues) {
    collector.recordSeekRecovery(ms);
  }

  const report = collector.getReport();
  // p50 index = ceil(0.5*5)-1 = 2 -> value 300
  // p90 index = ceil(0.9*5)-1 = 4 -> value 500
  assertEq(report.recoveryLatency.median, 300, 'median of 100..500 step 100 should be 300');
  assertEq(report.recoveryLatency.p90, 500, 'p90 of 5 elements = index ceil(0.9*5)-1 = 4 -> value 500');
}

async function testContentPreservationRatio() {
  section('contentPreservationRatio = wordsHeard / wordsRequested');
  const { MetricsCollector } = createMetricsEnv();
  const collector = new MetricsCollector();

  collector.recordWordsRequested(100);
  collector.recordWordsHeard(90);

  const report = collector.getReport();
  assertClose(report.contentPreservationRatio, 0.9, 0.001, '90/100 = 0.9');

  // Test edge case: zero requested
  const collector2 = new MetricsCollector();
  collector2.recordWordsHeard(50); // no words requested
  const report2 = collector2.getReport();
  assertEq(report2.contentPreservationRatio, 1, 'no words requested should give ratio 1 (no loss)');

  // Test drops count as cost (wordsHeard < wordsRequested)
  const collector3 = new MetricsCollector();
  collector3.recordWordsRequested(200);
  collector3.recordWordsHeard(150);
  const report3 = collector3.getReport();
  assertClose(report3.contentPreservationRatio, 0.75, 0.001, '150/200 = 0.75');
}

async function testCacheServiceRatio() {
  section('cacheServiceRatio = cacheHits / (cacheHits + cacheMisses)');
  const { MetricsCollector } = createMetricsEnv();
  const collector = new MetricsCollector();

  for (let i = 0; i < 8; i++) collector.recordCacheHit();
  for (let i = 0; i < 2; i++) collector.recordCacheMiss();

  const report = collector.getReport();
  assertClose(report.cacheServiceRatio, 0.8, 0.001, '8/(8+2) = 0.8');

  // Test edge case: zero hits+misses
  const collector2 = new MetricsCollector();
  const report2 = collector2.getReport();
  assertEq(report2.cacheServiceRatio, 1, 'no cache operations should give ratio 1');
}

async function testContaminationCount() {
  section('contaminationCount = segments from stale generations played');
  const { MetricsCollector } = createMetricsEnv();
  const collector = new MetricsCollector();

  // Record segments from current generation (should NOT count as contamination)
  collector.recordSegmentPlayed({ latenessMs: 10, generation: 2 });
  collector.recordSegmentPlayed({ latenessMs: 20, generation: 2 });

  // Record segments from stale generation (should count as contamination)
  collector.recordContamination();
  collector.recordContamination();

  const report = collector.getReport();
  assertEq(report.contaminationCount, 2, 'two stale generation segments played = 2');
}

async function testGetReportReturnsAllMetrics() {
  section('getReport() returns all metrics with distributions, not means');
  const { MetricsCollector } = createMetricsEnv();
  const collector = new MetricsCollector();

  collector.recordSegmentPlayed({ latenessMs: 50, generation: 1 });
  collector.recordSeekRecovery(200);
  collector.recordWordsRequested(100);
  collector.recordWordsHeard(95);
  collector.recordCacheHit();
  collector.recordCacheMiss();
  collector.recordContamination();

  const report = collector.getReport();

  // Verify all keys present
  assert('slotError' in report, 'slotError present');
  assert('recoveryLatency' in report, 'recoveryLatency present');
  assert('contentPreservationRatio' in report, 'contentPreservationRatio present');
  assert('cacheServiceRatio' in report, 'cacheServiceRatio present');
  assert('contaminationCount' in report, 'contaminationCount present');
  assert('sessionDurationMs' in report, 'sessionDurationMs present');

  // Verify distributions (median/p90), not means
  assert('median' in report.slotError, 'slotError has median');
  assert('p90' in report.slotError, 'slotError has p90');
  assert('median' in report.recoveryLatency, 'recoveryLatency has median');
  assert('p90' in report.recoveryLatency, 'recoveryLatency has p90');

  // Verify no 'mean' or 'average' keys
  assert(!('mean' in report.slotError), 'slotError should not have mean');
  assert(!('average' in report.slotError), 'slotError should not have average');
}

async function testArrayCapping() {
  section('Array capping — arrays do not grow beyond MAX_SAMPLES (1000)');
  const { MetricsCollector } = createMetricsEnv();
  const collector = new MetricsCollector();

  // Add 1500 samples (over the 1000 cap)
  for (let i = 0; i < 1500; i++) {
    collector.recordSegmentPlayed({ latenessMs: i, generation: 1 });
    collector.recordSeekRecovery(i);
  }

  // Internal arrays should be capped
  // Note: we can't directly access private arrays, but we can verify via getReport
  // that the percentile calculation still works correctly with capped data
  const report = collector.getReport();

  // With 1500 samples capped to 1000, the last 1000 samples are 500-1499
  // median should be around 999/2 = 500 from the capped range, but wait...
  // The percentile function uses the internal array which should be capped
  // Let's verify the arrays don't exceed MAX_SAMPLES by checking the percentile
  // is computed from the last 1000 values (500-1499)
  // median of 500..1499 (1000 values) = index ceil(500)-1 = 499 = 999
  // p90 of 1000 values = index ceil(900)-1 = 899 = 1399
  assertClose(report.slotError.median, 999, 5, 'median should reflect capped array (last 1000 samples)');
  assertClose(report.slotError.p90, 1399, 5, 'p90 should reflect capped array (last 1000 samples)');

  // Also verify MAX_SAMPLES constant is accessible/defined
  assertEq(collector.MAX_SAMPLES, 1000, 'MAX_SAMPLES constant is 1000');
}

async function run() {
  await testSlotErrorMedianP90();
  await testRecoveryLatencyMedianP90();
  await testContentPreservationRatio();
  await testCacheServiceRatio();
  await testContaminationCount();
  await testGetReportReturnsAllMetrics();
  await testArrayCapping();

  console.log(`\n${'='.repeat(60)}`);
  console.log(`METRICS TESTS: ${_pass} passed, ${_fail} failed`);
  console.log(`${'='.repeat(60)}`);
  process.exit(_fail > 0 ? 1 : 0);
}

run().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});