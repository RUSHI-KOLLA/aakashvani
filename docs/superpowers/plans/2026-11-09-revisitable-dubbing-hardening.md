# Revisitable Dubbing Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Harden the AakashVani live dubbing pipeline to handle non-monotonic playback (seek, pause, rate change, rewind) with bounded memory, measurable recovery, and accounted content preservation — without adding server round trips or large models.

**Architecture:** Extend the existing generation-counter invalidation, ready-time scheduling, and per-segment instrumentation. Add ratechange handling, persistent cache layer, session-level metrics aggregation, and a real-browser verification harness. Each change is a surgical extension of mechanisms already proven in PROJECT_STATE.md.

**Tech Stack:** Chrome MV3 extension (JavaScript), FastAPI backend (Python), Piper ONNX TTS, Chrome Translator API (edge) / Sarvam (cloud fallback), faster-whisper ASR. No new dependencies.

**Spec:** PROJECT_STATE.md (current state), this plan's framing (problem statement, constraints, gaps)

---

## Global Constraints

- **Memory budget:** Fixed upper bound. No unbounded growth. Current caches: 20 entries each. Any increase must have a hard ceiling.
- **Latency budget:** Translation + TTS must stay ≤ 2s P99 (current benchmark: ~1.1s P50, ~2.85s P99). No change may regress this.
- **Local-first:** Translation runs on-device (Chrome Translator API). TTS runs locally (Piper ONNX). Sarvam is opt-in fallback only.
- **No server round trip per segment:** All scheduling, caching, invalidation happens in the extension process.
- **No new external dependencies:** Only Chrome APIs, existing backend endpoints, and web platform APIs.
- **Real-browser verification required before claiming any behaviour works:** Deterministic VM tests are necessary but not sufficient.
- **Metrics reported as distributions (median, P90), not means.**

---

## Review Focus

| # | Input / Condition | Expected Behaviour | Owning Task |
|---|-------------------|-------------------|-------------|
| 1 | `ratechange` event (0.25×, 0.5×, 1.25×, 1.5×, 2×) | Scheduler adapts `targetStart`/`targetEnd` without desync; audio preserves pitch; no gaps or overlaps | Task 1 |
| 2 | Rapid seek back into already-played region (rewind ≤ 30s) | Cache hit serves audio within 100ms; no regeneration; generation counter does not invalidate valid cache entries | Task 2 |
| 3 | Seek forward into ungenerated region (> 30s rewind) | Generation increment invalidates stale segments; pipeline regenerates from new playhead; recovery latency ≤ 2s P90 | Task 3 |
| 4 | Extension reload mid-session | Persistent cache (IndexedDB) restores translation + TTS entries; segment identity (source-time) enables resume | Task 2 |
| 5 | Long session (> 1 hour) with mixed seek/pause/ratechange | No memory leak; periodic cleanup bounds all structures; metrics report session aggregates correctly | Task 4 |

---

## File Map

| File | Responsibility | Changes |
|------|----------------|---------|
| `extension/src/popup/sync_controller.js` | Pipeline orchestration, scheduler, caches, generation | Ratechange handler, persistent cache hooks, metrics aggregation |
| `extension/src/popup/content.js` | Caption capture, video event binding | `ratechange` listener, extended `seeked` metadata |
| `extension/src/popup/transcript_controller.js` | Reconciliation, segment lifecycle | No change (stable) |
| `extension/src/offscreen.js` | Translator API, ASR capture | No change (stable) |
| `extension/src/popup/service_worker.js` | Backend routing, offscreen lifecycle | No change (stable) |
| `extension/src/popup/persistent_cache.js` | **NEW** IndexedDB wrapper for translation/TTS caches | New file |
| `extension/src/popup/metrics_collector.js` | **NEW** Session metrics aggregation + reporting | New file |
| `extension/tests/test_ratechange.js` | **NEW** Ratechange behaviour tests | New file |
| `extension/tests/test_persistent_cache.js` | **NEW** Cache persistence tests | New file |
| `extension/tests/test_metrics.js` | **NEW** Metrics aggregation tests | New file |
| `extension/tests/test_browser_e2e.js` | **NEW** Playwright real-browser harness | New file |
| `backend/app/main.py` | FastAPI app | Add cache stats endpoint (optional) |

---

## Task 1: Ratechange Handling in Scheduler

**Files:**
- Modify: `extension/src/popup/sync_controller.js:637-640` (enable drift monitor with rate awareness)
- Modify: `extension/src/popup/content.js` (add `ratechange` listener)
- Test: `extension/tests/test_ratechange.js`

**Interfaces:**
- Consumes: `video.playbackRate` (HTMLMediaElement), `TimelineScheduler` segments with `targetStart`/`targetEnd`
- Produces: `TimelineScheduler.handleRateChange(newRate)` — recomputes all pending segment timings

- [ ] **Step 1: Write failing test for ratechange handling**

```javascript
// extension/tests/test_ratechange.js
// Test: ratechange 0.5x → scheduler stretches pending targetEnd, preserves pitch
// Test: ratechange 2x → scheduler compresses pending targetEnd, preserves pitch
// Test: ratechange during playback → current segment completes at adjusted rate, next segments scheduled correctly
// Test: ratechange + seek combination → generation invalidation still works
```

Run: `node extension/tests/test_ratechange.js` → Expected: FAIL (no handler exists)

- [ ] **Step 2: Add `ratechange` listener in `content.js`**

In `bindVideo()` (after line 631), add:
```javascript
const rateChangeHandler = () => controller.handleRateChange?.(v.playbackRate);
v.addEventListener('ratechange', rateChangeHandler);
_videoRefs.ratechange = rateChangeHandler;
```
Update cleanup in `bindVideo()` (line 590-597) to remove `ratechange` listener.

- [ ] **Step 3: Implement `TimelineScheduler.handleRateChange(newRate)` in `sync_controller.js`**

Signature: `handleRateChange(rate: number): void`
- If `rate === 1`, no-op.
- For each segment with `state === 'ready'` or `state === 'playing'` and `generation === this._generation`:
  - `targetStart` unchanged (anchored to video timeline)
  - `targetEnd = targetStart + (originalDuration / rate)`
  - If `state === 'playing'`, set `audio.playbackRate = rate` (preservesPitch already true)
- Update `checkDrift()` (lines 637-640) to use `video.playbackRate` when comparing `video.currentTime` vs segment progress.

- [ ] **Step 4: Wire `SyncController.handleRateChange` to scheduler**

In `SyncController` (after line 1578), add:
```javascript
handleRateChange(rate) {
  this.scheduler.handleRateChange(rate);
  this.scheduler.tick(); // re-evaluate immediately
}
```

- [ ] **Step 5: Run test to verify pass**

Run: `node extension/tests/test_ratechange.js` → Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add extension/src/popup/content.js extension/src/popup/sync_controller.js extension/tests/test_ratechange.js
git commit -m "feat: add ratechange handling to scheduler with pitch preservation"
```

---

## Task 2: Persistent Cache Layer (IndexedDB)

**Files:**
- Create: `extension/src/popup/persistent_cache.js`
- Modify: `extension/src/popup/sync_controller.js` (integrate persistent cache)
- Test: `extension/tests/test_persistent_cache.js`

**Interfaces:**
- Consumes: `SyncController._translationCache` (Map), `_ttsCache` (Map), `_cacheMax` (20)
- Produces: `PersistentCache` class with `get(key)`, `set(key, value)`, `clear()`, `hydrate()` → loads into memory Maps on startup

- [ ] **Step 1: Write failing test for persistent cache**

```javascript
// extension/tests/test_persistent_cache.js
// Test: set/get roundtrip survives extension reload (simulated via new instance)
// Test: LRU eviction respects _cacheMax across persistence boundary
// Test: cache keys include provider (piper|sarvam) so no collision
// Test: clear() wipes both memory and IndexedDB
// Test: hydrate() called on SyncController construction restores entries
```

Run: `node extension/tests/test_persistent_cache.js` → Expected: FAIL (file doesn't exist)

- [ ] **Step 2: Create `persistent_cache.js`**

```javascript
// extension/src/popup/persistent_cache.js
class PersistentCache {
  constructor(name, maxEntries = 20) { ... }
  async init() { ... } // opens IDB, creates objectStore
  async get(key) { ... }
  async set(key, value) { ... } // enforces LRU via timestamp
  async clear() { ... }
  async hydrate(memoryMap) { ... } // loads all entries into provided Map
}
window.PersistentCache = PersistentCache;
// CommonJS export for tests
if (typeof module !== 'undefined' && module.exports && typeof window === 'undefined') {
  module.exports = { PersistentCache };
}
```

- [ ] **Step 3: Integrate in `SyncController` constructor**

In `SyncController` (after line 716), replace `_translationCache` and `_ttsCache` initialization:
```javascript
this._persistentTranslationCache = new PersistentCache('translation', this._cacheMax);
this._persistentTtsCache = new PersistentCache('tts', this._cacheMax);
await this._persistentTranslationCache.init();
await this._persistentTtsCache.init();
this._translationCache = new Map();
this._ttsCache = new Map();
await this._persistentTranslationCache.hydrate(this._translationCache);
await this._persistentTtsCache.hydrate(this._ttsCache);
```

- [ ] **Step 4: Update cache set/delete to persist**

In `processLine()` (lines 1334-1339, 1395-1400) and `retryCheckpointBuffer()` (line 1422), after memory Map mutation:
```javascript
await this._persistentTranslationCache.set(cacheKey, translated);
await this._persistentTtsCache.set(ttsCacheKey, audioBase64);
```
In `chrome.storage.onChanged` language change handler (lines 872-873), also call:
```javascript
await this._persistentTranslationCache.clear();
await this._persistentTtsCache.clear();
```

- [ ] **Step 5: Run test to verify pass**

Run: `node extension/tests/test_persistent_cache.js` → Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add extension/src/popup/persistent_cache.js extension/src/popup/sync_controller.js extension/tests/test_persistent_cache.js
git commit -m "feat: add IndexedDB persistent cache for translation and TTS with LRU eviction"
```

---

## Task 3: Recovery Latency Measurement & Seek Invalidation Refinement

**Files:**
- Modify: `extension/src/popup/sync_controller.js` (recovery timing, seek invalidation)
- Modify: `extension/src/popup/content.js` (seek metadata)
- Test: `extension/tests/test_recovery_latency.js` (new)

**Interfaces:**
- Consumes: `SyncController._generation`, `TimelineScheduler.invalidateStaleGenerations()`, `video.currentTime`
- Produces: `recoveryLatencyMs` metric per seek — time from seek `seeked` event to first new-language audio `playbackStartedAt`

- [ ] **Step 1: Write failing test for recovery latency**

```javascript
// extension/tests/test_recovery_latency.js
// Test: seek forward > 30s → generation increments, stale segments discarded, recoveryLatencyMs recorded
// Test: seek backward ≤ 30s (within cache window) → cache hit, recoveryLatencyMs < 100ms
// Test: seek during pause → recovery measured from play, not seek
// Test: rapid consecutive seeks → only last seek's recovery measured, intermediate discarded
```

Run: `node extension/tests/test_recovery_latency.js` → Expected: FAIL

- [ ] **Step 2: Add seek metadata in `content.js`**

In `seekedHandler` (line 613), capture `seekDirection` and `seekDistance`:
```javascript
const seekDirection = v.currentTime > _lastSeekTime ? 'forward' : 'backward';
const seekDistance = Math.abs(v.currentTime - _lastSeekTime);
controller.recordSeek?.({ direction: seekDirection, distance: seekDistance, from: _lastSeekTime, to: v.currentTime });
```

- [ ] **Step 3: Implement seek recording and recovery timing in `SyncController`**

Add to `SyncController`:
```javascript
_seekStartTime: 0,
_seekMeta: null,

recordSeek(meta) {
  this._seekMeta = meta;
  this._seekStartTime = Date.now();
  // Flush triggers generation increment in flush() (line 1581)
},

// In scheduler.onSegmentPlaybackTiming (line 764), after first new-generation segment plays:
if (this._seekStartTime && !this._recoveryRecorded) {
  const recoveryMs = Date.now() - this._seekStartTime;
  this._resourceStats.recoveryLatencyMs = recoveryMs;
  this._recoveryRecorded = true;
  console.log(`[AakashVani] seek recovery: ${recoveryMs}ms (${this._seekMeta.direction} ${this._seekMeta.distance.toFixed(1)}s)`);
  this._seekStartTime = 0;
}
```

- [ ] **Step 4: Refine invalidation to preserve cache for short rewinds**

In `TimelineScheduler.invalidateStaleGenerations()` (line 99), only discard segments where `generation < currentGeneration` AND (`targetStart < video.currentTime - CACHE_WINDOW_S` OR `state === 'translating'|'synthesizing'`). Add constant `CACHE_WINDOW_S = 30` (configurable).

- [ ] **Step 5: Run test to verify pass**

Run: `node extension/tests/test_recovery_latency.js` → Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add extension/src/popup/content.js extension/src/popup/sync_controller.js extension/tests/test_recovery_latency.js
git commit -m "feat: add recovery latency measurement and cache-aware seek invalidation"
```

---

## Task 4: Session Metrics Aggregation & Reporting

**Files:**
- Create: `extension/src/popup/metrics_collector.js`
- Modify: `extension/src/popup/sync_controller.js` (wire metrics collector)
- Test: `extension/tests/test_metrics.js`

**Interfaces:**
- Consumes: `TimelineScheduler.getSegmentMetrics()`, `TranscriptController.getStats()`, `SyncController.getPrefetchStats()`, `getLanguageSwitchStats()`, `getResourceStats()`, `getEvidenceReport()`
- Produces: `MetricsCollector` with `recordSessionStart()`, `recordSeekRecovery(ms)`, `recordContamination(count)`, `recordContentPreservation(heard, requested)`, `getReport()` → { slotError: {median, p90}, recoveryLatency: {median, p90}, contentPreservationRatio, cacheServiceRatio, contaminationCount, sessionDurationMs }

- [ ] **Step 1: Write failing test for metrics aggregation**

```javascript
// extension/tests/test_metrics.js
// Test: slotError median/p90 computed from segment latenessMs
// Test: recoveryLatency median/p90 from seek recovery samples
// Test: contentPreservationRatio = wordsHeard / wordsRequested (drops count as cost)
// Test: cacheServiceRatio = cacheHits / (cacheHits + cacheMisses)
// Test: contaminationCount = segments from stale generations played
// Test: getReport() returns all metrics with distributions, not means
```

Run: `node extension/tests/test_metrics.js` → Expected: FAIL

- [ ] **Step 2: Create `metrics_collector.js`**

```javascript
// extension/src/popup/metrics_collector.js
class MetricsCollector {
  constructor() {
    this._sessionStart = Date.now();
    this._slotErrors = [];      // segment latenessMs from scheduler
    this._recoveryLatencies = []; // seek recovery ms
    this._wordsHeard = 0;
    this._wordsRequested = 0;
    this._cacheHits = 0;
    this._cacheMisses = 0;
    this._contaminationCount = 0;
  }
  recordSegmentPlayed(segment) { ... } // pushes latenessMs
  recordSeekRecovery(ms) { ... }
  recordWordsHeard(count) { ... }
  recordWordsRequested(count) { ... }
  recordCacheHit() { ... }
  recordCacheMiss() { ... }
  recordContamination() { ... }
  getReport() {
    const p = (arr, pct) => arr.length ? arr.sort((a,b)=>a-b)[Math.ceil(pct/100*arr.length)-1] : 0;
    return {
      slotError: { median: p(this._slotErrors, 50), p90: p(this._slotErrors, 90) },
      recoveryLatency: { median: p(this._recoveryLatencies, 50), p90: p(this._recoveryLatencies, 90) },
      contentPreservationRatio: this._wordsRequested ? this._wordsHeard / this._wordsRequested : 1,
      cacheServiceRatio: (this._cacheHits + this._cacheMisses) ? this._cacheHits / (this._cacheHits + this._cacheMisses) : 1,
      contaminationCount: this._contaminationCount,
      sessionDurationMs: Date.now() - this._sessionStart,
    };
  }
}
window.MetricsCollector = MetricsCollector;
if (typeof module !== 'undefined' && module.exports && typeof window === 'undefined') {
  module.exports = { MetricsCollector };
}
```

- [ ] **Step 3: Wire into `SyncController`**

In `SyncController` constructor (after line 702):
```javascript
this.metrics = new MetricsCollector();
```

In `scheduler.onSegmentPlaybackTiming` (line 764):
```javascript
this.metrics.recordSegmentPlayed(seg);
if (seg.state === 'playing' && seg.generation < this._generation) this.metrics.recordContamination();
```

In cache get/set (lines 1305, 1358):
```javascript
if (this._translationCache.has(cacheKey)) this.metrics.recordCacheHit(); else this.metrics.recordCacheMiss();
```

In `TranscriptController` segment completion (line 718), wire words heard:
```javascript
// After markCompleted, push word count to metrics
if (this.syncController?.metrics) this.syncController.metrics.recordWordsHeard(seg.textLength);
```

- [ ] **Step 4: Expose report via popup or console command**

Add to `SyncController`:
```javascript
getMetricsReport() { return this.metrics.getReport(); }
```
Add `chrome.runtime.onMessage` handler for `GET_METRICS_REPORT` in service worker or sync_controller.

- [ ] **Step 5: Run test to verify pass**

Run: `node extension/tests/test_metrics.js` → Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add extension/src/popup/metrics_collector.js extension/src/popup/sync_controller.js extension/tests/test_metrics.js
git commit -m "feat: add session metrics collector with slot error, recovery, preservation, cache ratios"
```

---

## Task 5: Real-Browser Verification Harness (Playwright)

**Files:**
- Create: `extension/tests/test_browser_e2e.js`
- Create: `extension/tests/e2e/fixtures/` (test video page, mock backend)
- Modify: `package.json` (add test script)

**Interfaces:**
- Consumes: Built extension (`extension/src`), Playwright Chrome, local backend (FastAPI)
- Produces: E2E test suite that loads extension, plays YouTube video, triggers seek/pause/ratechange, asserts metrics

- [ ] **Step 1: Write failing E2E test skeleton**

```javascript
// extension/tests/test_browser_e2e.js
const { chromium } = require('playwright');
const path = require('path');

test('extension loads and dubs video', async () => {
  const extensionPath = path.resolve(__dirname, '../../src');
  const context = await chromium.launchPersistentContext('', {
    headless: false,
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
      '--use-fake-ui-for-media-stream', // for tabCapture
      '--use-fake-device-for-media-stream',
    ],
  });
  // ... navigate to test video, configure extension, verify dub audio plays
  await context.close();
});
```

Run: `node extension/tests/test_browser_e2e.js` → Expected: FAIL (harness incomplete)

- [ ] **Step 2: Create test video fixture**

Create `extension/tests/e2e/fixtures/test-video.html` — a minimal HTML page with `<video>` + TextTrack captions (no YouTube dependency). Serve via `http-server` in test setup.

- [ ] **Step 3: Implement backend mock or use real backend**

Option A: Start real backend (`uvicorn app.main:app --port 8000`) in test `beforeAll`.
Option B: Mock `/api/v1/translate`, `/api/v1/tts/piper`, `/api/v1/asr` with `page.route()`.

Use Option A for fidelity; Option B for speed. Start with A.

- [ ] **Step 4: Implement seek/pause/ratechange test scenarios**

```javascript
test('seek backward within cache window hits persistent cache', async () => { ... });
test('seek forward triggers regeneration with recovery latency < 2s P90', async () => { ... });
test('ratechange 0.5x stretches audio without gaps', async () => { ... });
test('pause/resume preserves sync', async () => { ... });
test('extension reload restores cache from IndexedDB', async () => { ... });
```

- [ ] **Step 5: Assert metrics collection**

After each scenario, call `chrome.runtime.sendMessage({type: 'GET_METRICS_REPORT'})` and verify distributions.

- [ ] **Step 6: Run test to verify pass**

Run: `node extension/tests/test_browser_e2e.js` → Expected: PASS (all scenarios green)

- [ ] **Step 7: Commit**

```bash
git add extension/tests/test_browser_e2e.js extension/tests/e2e/fixtures/ package.json
git commit -m "feat: add Playwright E2E harness with seek/pause/ratechange/reload scenarios"
```

---

## Task 6: Configuration & Constants Cleanup

**Files:**
- Modify: `extension/src/popup/sync_controller.js` (expose new constants)
- Modify: `extension/src/popup/content.js` (expose seek threshold)
- Modify: `extension/src/popup/popup.html` + `popup.js` (UI for new settings)

**Interfaces:**
- Produces: User-configurable `CACHE_WINDOW_S`, `LATE_POLICY`, `MAX_CACHE_ENTRIES`, `ENABLE_PERSISTENT_CACHE`

- [ ] **Step 1: Add constants to `SyncController` config**

In `SyncController` constructor (line 652), add to `this.settings` defaults:
```javascript
cacheWindowS: 30,
latePolicy: 'drop',
maxCacheEntries: 20,
persistentCache: true,
```

- [ ] **Step 2: Wire settings UI in `popup.html` + `popup.js`**

Add controls for Cache Window (seconds), Late Policy (dropdown), Max Cache Entries, Persistent Cache (checkbox).

- [ ] **Step 3: Apply settings in `SyncController`**

In `chrome.storage.onChanged` (line 842), handle new keys and update scheduler/constants.

- [ ] **Step 4: Run existing tests to verify no regression**

Run: `for t in transcript_regression transcript_controller processline_lifecycle caption_pipeline adversarial tts_routing sarvam_api_key asr_fallback translation_mode; do node extension/tests/test_$t.js; done`

- [ ] **Step 5: Commit**

```bash
git add extension/src/popup/sync_controller.js extension/src/popup/popup.html extension/src/popup/popup.js
git commit -m "feat: expose cache window, late policy, persistent cache as user settings"
```

---

## Execution Order & Dependencies

```
Task 1 (Ratechange) ──────────────────┐
Task 2 (Persistent Cache) ────────────┼──▶ Task 4 (Metrics) ──▶ Task 5 (E2E)
Task 3 (Recovery Latency) ────────────┘           │
Task 6 (Config) ──────────────────────────────────┘
```

- Tasks 1, 2, 3 can run in parallel (independent files).
- Task 4 depends on 1, 2, 3 for metric sources.
- Task 5 depends on 1–4 for full behaviour.
- Task 6 is independent, can run anytime.

---

## Self-Review Checklist

- [x] Spec coverage: All 5 Review Focus items have owning tasks with tests.
- [x] Step scan: Each step is one action with checkable result (test fail → implement → test pass → commit).
- [x] Type consistency: `PersistentCache` methods match `SyncController` usage; `MetricsCollector` consumes existing scheduler/transcript stats.
- [x] Review Focus: All 5 critical failure modes pinned to tasks.
- [x] Proportion: Plan is ~200 lines for ~6 tasks × 6 steps = ~36 steps. No code bodies beyond signatures/algorithms.

---

**Plan complete and saved to `docs/superpowers/plans/2026-11-09-revisitable-dubbing-hardening.md`.**

**Recommended execution: Subagent-driven**, because:
- Tasks 1–3 touch different files (`sync_controller.js`, `content.js`, new files) and can be implemented independently.
- Each task has clear test boundaries; a fresh reviewer per task catches interface mismatches early.
- The E2E harness (Task 5) is the integration gate — independent review ensures it actually exercises the behaviours Tasks 1–4 claim to fix.
- Cost of a shipped mistake: silent cache corruption or metric misreporting that undermines the project's evidence-based framing.

Please review the plan. Does it capture what you want, and which approach should we use?