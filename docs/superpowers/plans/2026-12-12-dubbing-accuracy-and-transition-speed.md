# Dubbing Accuracy and Transition Speed Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop wrong/missing speech during normal dubbing and make forward seek, backward seek, and language switching fast, while preserving all existing uncommitted work.

**Architecture:** Phase 1 fixes the specific normal-playback loss/corruption paths (UI substring filter, global generation bump on caption corrections, absent commit timer, over-eager anchor, zero-overlap cue append, full-text repeats, fake audio success, silent queue drops). Phase 2 removes self-inflicted latency (clearing language-keyed caches, single translator, no proactive checkpoint warm-up). The append-only transcript and generation-gated playback stay; no audio that already played is ever retracted.

**Tech Stack:** Chrome MV3 extension (JavaScript), Node ≥ 18 test harness (VM sandbox loading real source), FastAPI/Piper backend unchanged, no new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-12-dubbing-accuracy-and-transition-speed-design.md`

## Global Constraints

- Working tree baseline: 26 modified tracked files + 9 untracked files. Do not discard, overwrite, or silently absorb them; Task 0 snapshots them first.
- No new dependencies, no new backend endpoints, no changes to the privacy/local-first model.
- Exact constants from the spec: `MIN_STABILITY_MS=300`, `MAX_STABILITY_MS=2000`, `HARD_CAP_STABILITY_MS=4000`, `MIN_PHRASE_WORDS=6` (`transcript_controller.js:21-38`); cache LRU 20 entries; `LOOKAHEAD=3`; `MAX_QUEUE=8` (raised in Task 6); checkpoint buffer 10; `cacheWindowS=30`; audio retry cap 2; translator map cap 3; checkpoint poll bound 300 × 2 s with single-flight.
- Backward-seek promotion path (`sync_controller.js:130-143`) is preserved unchanged.
- Language switch and forward seek keep generation invalidation of *segments*; they do not clear caches.
- Caption corrections never stop an already-playing segment.
- Tests are deterministic VM/unit tests; do not claim real-browser accuracy. `npm test` excludes `test_browser_e2e.js` (metrics only).

## Review Focus

| Input / condition | Expected behavior | Owning task / test |
|---|---|---|
| Ordinary speech containing `like`, `about`, `press`, `audio`, `cc` (e.g. "A tax cut is likely.", "I would like to talk about the account") | Dispatched for dubbing; only exact standalone UI strings rejected | Task 1 / `test_caption_filter.js` + `test_caption_pipeline.js` |
| Caption correction (`replace`) while an earlier segment is synthesizing and another is playing | Only that caption's queued/in-flight/not-yet-playing segments cancelled; generation unchanged; playing audio untouched | Task 2 / `test_caption_correction.js` |
| Short unpunctuated cue observed once, then no further captions | Committed by 2000 ms (or hard cap 4000 ms) without a second observation | Task 3 / `test_commit_timer.js` |
| Language switch while old-language audio is playing and caches are warm | Old audio stopped via generation, caches retained, warm-up messages sent once per language | Task 7 + Task 8 / `test_language_switch.js`, `test_language_warmup.js` |
| Forward seek into a previously dubbed region with cache entries | No cache clearing, no transcript carry-over, generation still blocks stale audio, ducking restored | Task 7 / `test_recovery_latency.js` |

---

## Task 0: Snapshot the baseline (preflight)

**Files:** none (git state only)

**Interfaces:**
- Consumes: current working tree.
- Produces: a clean working tree on a new branch with the user's work committed as `wip: pre-fix baseline`, so each later task's `git add <path>` contains only that task's edits.

- [ ] **Step 1: Confirm approval to snapshot the working tree**

Ask the user explicitly. If not approved, stop — do not start Task 1.

- [ ] **Step 2: Create the branch and commit the existing work as-is**

```bash
git switch -c dubbing-fixes
git add -A
git commit -m "wip: pre-fix baseline (user work preserved)"
git status --short
```

Expected: `git status --short` prints nothing. If any file remains, stop and report it.

---

## Task 1: Stop rejecting ordinary speech as YouTube UI

**Files:**
- Modify: `extension/src/popup/content.js:56-88` (remove `YOUTUBE_UI_SUBSTRINGS` at `:58-64` and the loop at `:70-74`; keep anchored regex at `:56`)
- Modify: `extension/tests/test_caption_pipeline.js:456-469` (assertion at `:468`)
- Test: `extension/tests/test_caption_filter.js` (new; use `createEnv` from `test_caption_pipeline.js`)

**Interfaces:**
- Consumes: `isSpokenCaption(text)` / caption observation in `content.js`; test env `createEnv({ withController: false })` with `setDomText(text)` and `env.enqueued`.
- Produces: no change to public interfaces.

- [ ] **Step 1: Write failing tests in `extension/tests/test_caption_filter.js`**

Assertions:
```js
assertEq(env.enqueued.length, 2, 'A tax cut is likely. is dispatched');
assertEq(env.enqueued[1].text, 'A tax cut is likely.', 'likely is not UI');
// standalone strings still rejected:
assertEq(isSpokenCaption('about'), false);
assertEq(isSpokenCaption('cc'), false);
```

- [ ] **Step 2: Run to verify failure**

Run: `node extension/tests/test_caption_filter.js`
Expected: FAIL (`enqueued.length` is 1, not 2).

- [ ] **Step 3: Delete the substring filter**

In `content.js`, delete `YOUTUBE_UI_SUBSTRINGS` and its loop inside `isYouTubeUI`; keep the anchored `YOUTUBE_UI_STRINGS.test(t)` and the letter/digit check. Also change `test_caption_pipeline.js:468` to:
```js
assertEq(env.enqueued.length, 2, 'short reused phrase with new words is dispatched');
assertEq(env.enqueued[1]?.text, 'A tax cut is likely.', 'new words preserved');
```

- [ ] **Step 4: Run tests to verify pass**

Run: `node extension/tests/test_caption_filter.js && node extension/tests/test_caption_pipeline.js`
Expected: both PASS with 0 failures.

- [ ] **Step 5: Commit**

```bash
git add extension/src/popup/content.js extension/tests/test_caption_filter.js extension/tests/test_caption_pipeline.js
git commit -m "fix: stop dropping ordinary captions containing UI-like substrings"
```

---

## Task 2: Make caption corrections cancel only their own segments

**Files:**
- Modify: `extension/src/popup/sync_controller.js:1589-1685` (`processLine`), `:1854-1863` (`invalidateCaption`), near `:387-396` (scheduler cancellation)
- Test: `extension/tests/test_caption_correction.js` (new; VM-load `sync_controller.js` + `persistent_cache.js` as in `test_word_loss_regression.js:17-24`)

**Interfaces:**
- Consumes: `caption.id`; `this.queue` items have `.id`, `this.inflight` items have `._aakashCid`, scheduler segments have `seg.caption.id`.
- Produces: `TimelineScheduler.cancelSegmentsForCaption(captionId) -> number` (cancels states `ready`, `pending`, `translating`, `synthesizing`; never `playing`/`completed`/`discarded`); `SyncController._captionVersions: Map<string, number>`; `SyncController.invalidateCaption(prevId)` keeps its signature but no longer increments `_generation`.

- [ ] **Step 1: Write failing test `extension/tests/test_caption_correction.js`**

Assertions:
```js
const gen = sc._generation;
sc.invalidateCaption('c1');
assertEq(sc._generation, gen, 'caption correction does not bump global generation');
assertEq(sc.scheduler.segments.find(s => s.caption.id === 'c1').state, 'discarded', 'only c1 cancelled');
assertEq(sc.scheduler.segments.find(s => s.caption.id === 'c2').state, 'playing', 'playing segment untouched');
assert(sc.queue.every(q => q.id !== 'c1'), 'c1 removed from queue');
```

- [ ] **Step 2: Run to verify failure**

Run: `node extension/tests/test_caption_correction.js`
Expected: FAIL (generation changed / c2 discarded).

- [ ] **Step 3: Implement targeted cancellation**

Add `cancelSegmentsForCaption(captionId)` to `TimelineScheduler` next to `invalidateSegmentsByCaptionId` (which stays unused). In `SyncController.invalidateCaption(prevId)`: if no id, return; increment `_captionVersions[prevId]`; filter `queue` by `q.id !== prevId` and `inflight` by `p._aakashCid !== prevId`; call `cancelSegmentsForCaption(prevId)`; increment the cancellation counter. Do **not** touch `_generation`, `_checkpointBuffer`, caches, or ducking.

In `processLine(caption, genAtStart)`, capture `const versionAtStart = this._captionVersions.get(caption.id) || 0` at entry and add `|| this._captionVersions.get(caption.id) !== versionAtStart` to every existing `genAtStart !== this._generation` guard (`:1590`, `:1616`, `:1620`, `:1643`, `:1645`, `:1680`) so a superseded in-flight result returns `null` before `addSegment`.

- [ ] **Step 4: Run tests to verify pass**

Run: `node extension/tests/test_caption_correction.js && node extension/tests/test_word_loss_regression.js`
Expected: both PASS, 0 failures.

- [ ] **Step 5: Commit**

```bash
git add extension/src/popup/sync_controller.js extension/tests/test_caption_correction.js
git commit -m "fix: cancel only corrected caption's segments, not the whole pipeline"
```

---

## Task 3: Commit pending text when captions stop arriving

**Files:**
- Modify: `extension/src/popup/transcript_controller.js:192-215` (constructor fields), `:315-490` (`reconcile`), `:514-548` (`_commitPending`), `:550-592` (`_checkStability`), `:887-910` (`reset`)
- Test: `extension/tests/test_commit_timer.js` (new)

**Interfaces:**
- Consumes: `CONFIG.MAX_STABILITY_MS`, `CONFIG.HARD_CAP_STABILITY_MS`; `reconcile(caption)`; `_checkStability(caption)`.
- Produces: `TranscriptController._commitTimers: Set<timeoutId>`; internal method `_armCommitTimers(caption)`; `reset()` clears timers.

- [ ] **Step 1: Write failing test with short config**

```js
const tc = new TranscriptController({ config: { MAX_STABILITY_MS: 40, HARD_CAP_STABILITY_MS: 80, MIN_PHRASE_WORDS: 6 } });
tc.reconcile(makeCaption('Welcome back', 1));
await delay(120);
assertEq(tc.committedPrefix, 'Welcome back', 'short unpunctuated cue commits without a second observation');
```

- [ ] **Step 2: Run to verify failure**

Run: `node extension/tests/test_commit_timer.js`
Expected: FAIL (`committedPrefix` is empty).

- [ ] **Step 3: Arm two bounded timers**

In the constructor add `this._commitTimers = new Set()` and `this._lastCaption = null`. In `reconcile`, set `_lastCaption = caption`; after stability handling, if `this.uncommitted`, call `_armCommitTimers(caption)`; if no pending, clear timers. `_armCommitTimers(caption)`: clear existing timers, then schedule callbacks at `MAX_STABILITY_MS` and `HARD_CAP_STABILITY_MS` that remove themselves from the set and call `_checkStability(this._lastCaption)`. In `_commitPending` and `reset()`, clear all timers. `_checkStability` stays unchanged (it already handles `max-wait` and `hard-cap`).

- [ ] **Step 4: Run tests to verify pass**

Run: `node extension/tests/test_commit_timer.js && node extension/tests/test_transcript_controller.js`
Expected: both PASS, 0 failures.

- [ ] **Step 5: Commit**

```bash
git add extension/src/popup/transcript_controller.js extension/tests/test_commit_timer.js
git commit -m "fix: commit pending captions when observations stop"
```

---

## Task 4: Keep committed text correct (anchor, zero-overlap, repeats)

**Files:**
- Modify: `extension/src/popup/transcript_controller.js:120-133` (`_recentRunAnchor`), `:327`, `:343-383` (cue change), `:463-482` (genuine repeat)
- Test: `extension/tests/test_text_correctness.js` (new)

**Interfaces:**
- Consumes: `_recentRunAnchor(committedW, newWords) -> number`; `reconcile(caption) -> segment[] | null`; `_normWord`.
- Produces: unchanged signatures; new anchor acceptance rule (≥2 words, ≥15 normalized chars, anchor only at committed index 0 or ending at committed tail).

- [ ] **Step 1: Write three failing tests**

```js
// (a) anchor must not strip one common leading word
const tc1 = new TranscriptController();
tc1.reconcile(makeCaption('He went to the store', 0));
const segs = tc1.reconcile(makeCaption('The weather is nice today my friend', 3));
assert(segs && segs.some(s => s.text.startsWith('The weather')), 'leading The retained');

// (b) zero-overlap cue change replaces stale pending, does not concatenate
const tc2 = new TranscriptController();
tc2.reconcile(makeCaption('Welcome back', 0));
tc2.reconcile(makeCaption('Thanks for watching this video today everyone.', 5));
assert(!/Welcome back Thanks/.test(tc2.committedPrefix + ' ' + tc2.uncommitted), 'unrelated passages not merged');

// (c) genuine repeat does not recommit the full text
const tc3 = new TranscriptController();
// seed committed prefix via two distinct cues, then replay identical text at a later cue time
assertEq(tc3.committedWords.filter(w => /^yeah$/i.test(w)).length, 1, 'repeat not duplicated');
```

- [ ] **Step 2: Run to verify failure**

Run: `node extension/tests/test_text_correctness.js`
Expected: FAIL on (a) and (b).

- [ ] **Step 3: Implement the three guards**

`_recentRunAnchor`: skip candidate runs shorter than 2 words or 15 normalized chars, and only consider `s === 0` or `s + j === committedW.length`. At `:327`, ignore an anchor shorter than that minimum. In the cue-change branch (`:361-379`), when `overlap === 0` and `this.uncommitted` is non-empty, assign `this.uncommitted = residualToAppend` and reset `uncommittedFirstSeen`/`uncommittedObservations` instead of concatenating. In the genuine-repeat branch (`:468-482`), add `&& !_isPrefixWords(newWords, committedW)` and create the segment from the residual (`newWords.slice(committedW.length).join(' ')`) rather than full `text`.

- [ ] **Step 4: Run tests to verify pass**

Run: `node extension/tests/test_text_correctness.js && node extension/tests/test_word_loss_regression.js && node extension/tests/test_transcript_regression.js`
Expected: all PASS, 0 failures.

- [ ] **Step 5: Commit**

```bash
git add extension/src/popup/transcript_controller.js extension/tests/test_text_correctness.js
git commit -m "fix: stop dropping, merging, and duplicating committed words"
```

---

## Task 5: Treat audio failure as a bounded retry, not success

**Files:**
- Modify: `extension/src/popup/sync_controller.js:624-677` (`_playSegment`), constructor (`onSegmentFailed` wiring near `:861-873`)
- Test: `extension/tests/test_audio_failure.js` (new)

**Interfaces:**
- Consumes: segment fields `retries` / `maxRetries` (`transcript_controller.js:622-623`); `this.onSegmentCompleted`; `TranscriptController.markFailed(segmentId, error)` (`:765`).
- Produces: `TimelineScheduler.onSegmentFailed(seg, reason) -> void`; `SyncController._retrySegmentAudio(seg, reason) -> void` (re-enqueue only if `seg.audio.currentTime === 0` and `(seg.retries || 0) < seg.maxRetries`, else `markFailed`).

- [ ] **Step 1: Write failing test**

```js
seg.audio.currentTime = 0;
seg.audio.onerror(new Error('decode'));
assertEq(seg.state, 'discarded', 'failed audio is not completed');
assertEq(sc.scheduler._segmentMetrics.segmentsPlayed, 0, 'failure not counted as played');
assertEq(retryCount, 1, 'retry re-enqueued once');
// failure after audio started is not retried
seg2.audio.currentTime = 0.5; seg2.audio.onerror(new Error('late'));
assertEq(retryCount, 1, 'no replay of audio already heard');
```

- [ ] **Step 2: Run to verify failure**

Run: `node extension/tests/test_audio_failure.js`
Expected: FAIL (state becomes `completed`, counter incremented).

- [ ] **Step 3: Split success from failure in `_playSegment`**

Replace `done` with `done(err)`: on `err`, if `seg.audio.currentTime > 0` or retries exhausted, set state `discarded`, `duck(false)`, call `onSegmentFailed(seg, String(err))`, and return without `onSegmentCompleted`; on success keep the existing behavior. Wire `seg.audio.onerror = () => done('decode')`, `seg.audio.play().catch(e => done(e))`, `seg.audio.onended = () => done()`. Move `segmentsPlayed++` inside the success branch. In `SyncController`, set `scheduler.onSegmentFailed = (seg, reason) => this._retrySegmentAudio(seg, reason)`; implement `_retrySegmentAudio` per the interface above with `seg.retries` incremented before re-enqueue.

- [ ] **Step 4: Run tests to verify pass**

Run: `node extension/tests/test_audio_failure.js && node extension/tests/test_processline_lifecycle.js`
Expected: both PASS, 0 failures.

- [ ] **Step 5: Commit**

```bash
git add extension/src/popup/sync_controller.js extension/tests/test_audio_failure.js
git commit -m "fix: retry failed audio instead of reporting it as played"
```

---

## Task 6: Stop silently dropping queued captions

**Files:**
- Modify: `extension/src/popup/sync_controller.js:1189-1194` (`enqueue`)
- Test: `extension/tests/test_queue_backpressure.js` (new)

**Interfaces:**
- Consumes: `enqueue(caption)`, `this.queue`, `this._resourceStats.staleDrops`.
- Produces: `SyncController.MAX_QUEUE = 20` static constant; no `queue.shift()` on overflow.

- [ ] **Step 1: Write failing test**

```js
const sc = makeController();
for (let i = 0; i < 9; i++) sc.enqueue(makeCaption(`caption ${i}`, i));
assertEq(sc.queue.length, 9, 'ninth caption retained');
assertEq(sc._resourceStats.staleDrops, 0, 'no silent stale drop');
```

- [ ] **Step 2: Run to verify failure**

Run: `node extension/tests/test_queue_backpressure.js`
Expected: FAIL (`queue.length` is 8, `staleDrops` is 1).

- [ ] **Step 3: Raise the bound and remove the silent drop**

Add `static MAX_QUEUE = 20` to `SyncController`; in `enqueue`, replace the `MAX_QUEUE = 8` local and `shift()` with a check against `SyncController.MAX_QUEUE` that logs and increments `staleDrops` without removing an existing caption. Keep the existing dedupe and pump behavior.

- [ ] **Step 4: Run tests to verify pass**

Run: `node extension/tests/test_queue_backpressure.js && node extension/tests/test_word_loss_regression.js`
Expected: both PASS, 0 failures.

- [ ] **Step 5: Commit**

```bash
git add extension/src/popup/sync_controller.js extension/tests/test_queue_backpressure.js
git commit -m "fix: retain queued captions instead of silently dropping the oldest"
```

---

## Task 7: Retain caches across language switch and forward seek

**Files:**
- Modify: `extension/src/popup/sync_controller.js:988-1018` (language `onChanged`), `:1927-1977` (`flush`), `:1025-1035` (`ttsBackend` change)
- Test: modify `extension/tests/test_language_switch.js`, `extension/tests/test_recovery_latency.js`

**Interfaces:**
- Consumes: `_translationCache`, `_ttsCache`, `_persistentTranslationCache`, `_persistentTtsCache`, `_generation`, `settings.language`.
- Produces: caches survive `flush(false)` and language changes; generation still increments on both; `_checkpointBuffer` still cleared.

- [ ] **Step 1: Write failing assertions**

In `test_language_switch.js` add: seed both caches, fire `chrome.storage.onChanged` with `language: { newValue: 'hi-IN', oldValue: 'te-IN' }`, then assert `sc._translationCache.size > 0 && sc._ttsCache.size > 0` and `sc._generation > genBefore` and every old-generation segment discarded. In `test_recovery_latency.js` add: seed caches, call `sc.flush(false)`, assert caches retained and `transcriptController.reset()` still called.

- [ ] **Step 2: Run to verify failure**

Run: `node extension/tests/test_language_switch.js && node extension/tests/test_recovery_latency.js`
Expected: FAIL (cache sizes 0).

- [ ] **Step 3: Keep caches, keep segment invalidation**

In the language handler: wrap the whole block (stats, settings, generation, cache removal) in `if (oldLanguage && oldLanguage !== newLanguage)`; keep `_generation++`, `setGeneration`, `invalidateStaleGenerations`, `_targetLanguage`, `_checkpointBuffer = []`; delete the four cache-clear calls at `:1013-1017`. In `flush()`: delete the cache-clear block at `:1951-1957`; keep `scheduler.clear()` for `preserveCache === false`. In the `ttsBackend` handler, keep clearing the memory TTS cache but replace the un-awaited persistent-clear call with a catch-wrapped promise (`void this._persistentTtsCache.clear().catch(() => {})`).

- [ ] **Step 4: Run tests to verify pass**

Run: `node extension/tests/test_language_switch.js && node extension/tests/test_recovery_latency.js && node extension/tests/test_persistent_cache.js`
Expected: all PASS, 0 failures.

- [ ] **Step 5: Commit**

```bash
git add extension/src/popup/sync_controller.js extension/tests/test_language_switch.js extension/tests/test_recovery_latency.js
git commit -m "perf: keep language-keyed caches across switches and forward seeks"
```

---

## Task 8: Warm translators and Piper checkpoints before they are needed

**Files:**
- Modify: `extension/src/offscreen.js:37-38,74-127,189-195` (translator map + `WARM_TRANSLATOR`)
- Modify: `extension/src/popup/service_worker.js:279-298,399-425` (`PREPARE_LANGUAGE` + single-flight)
- Modify: `extension/src/popup/sync_controller.js:988-1018,1927-1977` (send warm-up on switch/flush)
- Test: `extension/tests/test_language_warmup.js` (new)

**Interfaces:**
- Consumes: `prepareCheckpoint(lang, backend)` (`service_worker.js:279`); `_getTranslator(targetLang)` (`offscreen.js:74`); `chrome.runtime.sendMessage({ type, payload })` pattern (`service_worker.js:118`).
- Produces: internal messages `WARM_TRANSLATOR` with `payload.targetLang`, and `PREPARE_LANGUAGE` with `{ language, backend }`; `service_worker._preparing: Map<string, Promise>` (key `lang|backend`); `offscreen._translators: Map<code, translator>` capped at 3 (evict oldest).

- [ ] **Step 1: Write failing tests with mocked `chrome`**

```js
// service worker: capture the onMessage handler, send PREPARE_LANGUAGE twice concurrently
assertEq(prepareCalls, 1, 'only one checkpoint prepare per language/backend');
assert(warmTranslatorMessages === 1, 'translator warm-up requested once');
// offscreen: WARM_TRANSLATOR for te-IN then hi-IN
assertEq(translatorCreateCalls, 2, 'one translator per language');
// send WARM_TRANSLATOR te-IN again
assertEq(translatorCreateCalls, 2, 'existing translator reused');
```

- [ ] **Step 2: Run to verify failure**

Run: `node extension/tests/test_language_warmup.js`
Expected: FAIL (no listener handles the new types).

- [ ] **Step 3: Implement bounded warm-up**

In `offscreen.js`, replace `_translator`/`_translatorLang` with `_translators = new Map()` keyed by the resolved `code`; `_getTranslator` returns a cached entry or creates one, evicting the oldest when the map exceeds 3. In the message listener, handle `msg.type === 'WARM_TRANSLATOR'` by calling `_getTranslator(msg.payload.targetLang)` and replying `{ ok: true }` / `{ ok: false, error }`. In `service_worker.js`, add a `PREPARE_LANGUAGE` branch in the router that calls `prepareCheckpoint` through a `_preparing` Map guard (return `{ ok: true, warming: true }` when a call is in flight), sends `WARM_TRANSLATOR` to the offscreen document, and replies with the result. In `sync_controller.js`, call `_warmLanguage(language)` at the end of the guarded language-change handler and in `flush()` when `settings.mode !== 'off'`; `_warmLanguage` sends `chrome.runtime.sendMessage({ type: 'PREPARE_LANGUAGE', language, backend: settings.ttsBackend || 'piper' })` with a `.catch(() => {})`. Do not await it.

- [ ] **Step 4: Run tests to verify pass**

Run: `node extension/tests/test_language_warmup.js && node extension/tests/test_language_switch.js && node extension/tests/test_recovery_latency.js`
Expected: all PASS, 0 failures.

- [ ] **Step 5: Commit**

```bash
git add extension/src/offscreen.js extension/src/popup/service_worker.js extension/src/popup/sync_controller.js extension/tests/test_language_warmup.js
git commit -m "perf: pre-warm per-language translators and checkpoints with single-flight"
```

---

## Execution Order & Dependencies

```
Task 0 (snapshot, approval gate)
  └─ Task 1 ─ Task 2 ─ Task 3 ─ Task 4 ─ Task 5 ─ Task 6   (accuracy)
                                                └─ Task 7 ─ Task 8   (speed)
```

Tasks 1–6 are independent files/tests but land in this order so each reviewer sees a clean baseline. Task 7 depends on Task 2 (generation semantics) and Task 8 depends on Task 7 (warm-up trigger sites). Do not start Task 8 before Task 7 is reviewed.

## Self-Review Checklist

- [x] Spec coverage: every spec item mapped to a task; item 13 (re-dispatch last unheard phrase) intentionally deferred until measured.
- [x] Step scan: each step is one action with a checkable result; no TBDs.
- [x] Type consistency: `cancelSegmentsForCaption`, `_captionVersions`, `_commitTimers`, `onSegmentFailed`, `_retrySegmentAudio`, `_preparing`, `_translators`, `WARM_TRANSLATOR`, `PREPARE_LANGUAGE` used consistently across tasks.
- [x] Review Focus: all five conditions pinned to tests in owning tasks.
- [x] Proportion: plan states signatures, names, values and assertions; bodies only where algorithms are pinned by the spec.

**Plan complete and saved to `docs/superpowers/plans/2026-12-12-dubbing-accuracy-and-transition-speed.md`.**

Recommended execution: **Subagent-driven** — eight tasks touch the same two large controllers, interfaces cross tasks (`onSegmentFailed`, `_captionVersions`, warm-up messages), and a shipped mistake means wrong speech or a reintroduced double voice, so a fresh reviewer per task is worth the cost.
