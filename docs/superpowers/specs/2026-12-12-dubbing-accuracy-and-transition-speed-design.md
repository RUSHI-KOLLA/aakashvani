# Dubbing accuracy and transition speed — design

Date: 2026-12-12
Status: design only. No product code changed, nothing committed.

## Intent and why

The user sees two problems while using AakashVani:

1. **Accuracy:** during *normal playback*, with no seeking, speech is wrong or missing — phrases never spoken, leading words dropped, passages merged or duplicated.
2. **Speed:** forward seek, backward seek, and language switching should start the correct dub quickly; today forward seek and language switch are slow, and language switch has a long delay before new-language audio.

Recon established that both problems come from specific, reachable code paths, not from the general architecture. The append-only ("monotonic") transcript is deliberate and should stay; it is the reason cached audio can be trusted. Full non-monotonic text (retracting audio already spoken) is out of scope: it cannot physically unsay audio and would add re-synthesis cost without making transitions faster.

## Baseline and prerequisite

**Baseline is the current working tree, not committed `HEAD`.** The working tree has 26 modified tracked files and 9 untracked files. `HEAD` still has the old cue-change behavior: loading `HEAD` source into `test_word_loss_regression.js` produces 30 pass / 5 fail with 1,049 duplicate committed words where 52 are expected. The uncommitted edits are what make the suite green (~816 assertions across 21 suites, E2E excluded).

Prerequisite before any implementation: **snapshot the working tree** (WIP commit on a branch or a patch file) and review the modified files, separating dubbing work from unrelated edits (`backend/Dockerfile`, `backend/app/routers/indic_tts.py`, `backend/app/services/indic_tiny_tts_service.py`, `backend/app/services/local_translate_service.py`, and their tests). The snapshot needs explicit approval; the design itself changes nothing.

## Goals

- **G1 — no silent loss:** a spoken caption that passes the UI filter reaches translation, TTS, and playback, and is not discarded by a later correction.
- **G2 — no wrong text:** committed words are the words that were actually observed; no dropped leading words, no merged unrelated passages, no full-text duplicate commits.
- **G3 — no fake completion:** a failed or blocked `audio.play()` is not reported as a successfully played segment.
- **G4 — fast transitions:** backward seek stays near-instant; forward seek and language switch start correct audio after one pipeline latency, not a cold restart plus translator/checkpoint setup.
- **G5 — preserve existing work:** no uncommitted edit is overwritten, and the double-voice routing fixes stay intact.

## Non-goals

- No full non-monotonic/retractable transcript; no re-speaking of audio already heard.
- No new dependencies, no new backend endpoints, no change to the local-first/privacy model.
- No redesign of the cache LRU (20 entries) or the 30 s cache window in this change.
- No claim of real-browser accuracy without an actual browser run.

## Anti-goals (what would make this a failure)

- Reintroducing duplicate or double voice after the recent routing fixes.
- Making the existing fast backward-seek path slower.
- Unbounded memory or unbounded retry loops.
- Playing stale-generation or old-language audio in order to be fast.
- Clearing or overwriting the user's uncommitted changes.

## Constraints

- Chrome MV3 extension, JS, no new dependencies; FastAPI/Piper backend unchanged.
- Caption stability: `MIN_STABILITY_MS=300`, `MAX_STABILITY_MS=2000`, `HARD_CAP_STABILITY_MS=4000`, `MIN_PHRASE_WORDS=6` (`transcript_controller.js:21-38`).
- Bounds already in place: LRU 20 entries, `LOOKAHEAD=3`, `MAX_QUEUE=8`, checkpoint buffer 10, 30 s cache window.
- Tests run in this repo are deterministic VM/unit tests; no real-browser word-accuracy test exists, and `test_browser_e2e.js` asserts metrics only.
- Line numbers below are from the working tree at design time and may shift during implementation.

## Approaches considered

**A. Fix committed `HEAD` instead.** Rejected: `HEAD` lacks the uncommitted cue-change de-duplication, reschedule, rate-change, and language-setting fixes. It would mean re-solving known problems and discarding user work.

**B. Keep the working tree, fix accuracy first, then transition speed.** Chosen. The accuracy fixes remove pointless regeneration (the bogus generation bumps), which also helps speed; then the cache/translator changes make transitions fast without touching correctness rules. Small, surgical, testable in the existing harness.

**C. Full non-monotonic rewrite (versioned beliefs, retraction of spoken phrases).** Rejected: cannot unsay already-played audio, needs version-keyed caches and re-synthesis, makes flapping captions more expensive, and does not address either reported symptom.

## Decisions — how it gets built

### Phase 1: accuracy

1. **Remove the substring UI filter** (`content.js:58-74`). Keep the anchored `YOUTUBE_UI_STRINGS` regex at `:56` and the single `isYouTubeUI` check in `isSpokenCaption` (`:80-88`). Delete `YOUTUBE_UI_SUBSTRINGS` and its loop. This is the single largest source of missing words: sentences containing `like`, `about`, `share`, `audio`, `press`, or `cc` are rejected before dubbing, and `test_caption_pipeline.js:468` currently asserts that loss as expected.

2. **Remove the global generation bump from caption corrections.** `content.js:376-384` calls `invalidateCaption()` on `relation === 'replace'`; `sync_controller.js:1854-1863` increments `_generation` and invalidates all generations, destroying queued, synthesizing, and playing audio whose committed text is never re-emitted. Change it to cancel only the segments whose `sourceId` matches the corrected caption: segments already carry `sourceId` (`transcript_controller.js:605`). Add a bounded id→segments map in `SyncController` (queue, inflight, scheduler) so the targeted path is real — `invalidateSegmentsByCaptionId` (`sync_controller.js:387-396`) is currently dead because content IDs (`texttrack-…`) never match segment IDs (`seg-N-…`). **Never stop an already-playing segment for a caption correction**: cancelling it mid-audio would be the "unsay spoken audio" behavior this design excludes, and a correction that arrives after the phrase started is better heard once than truncated. Cancel only queued/in-flight segments. Ducking is restored when playback actually ends (`sync_controller.js:647-661`). Do not bump `_generation` for this path.

3. **Give `TranscriptController` its own commit timer.** It has no `setTimeout`/`setInterval`: `_checkStability()` (`transcript_controller.js:550-592`) runs only inside `reconcile()`, so a short unpunctuated cue can sit in `uncommitted` forever. Arm a timer when pending text or `uncommittedFirstSeen` changes; fire `_checkStability()` with the last caption at `MAX_STABILITY_MS` (2000 ms), hard-stop at `HARD_CAP_STABILITY_MS` (4000 ms); clear on commit, replace, and `reset()`; guard by generation. `content.js` only re-dispatches on text change (`:423-429`), so a timer is required.

4. **Tighten `_recentRunAnchor`** (`transcript_controller.js:120-133`, used at `:327`). It accepts a one-word overlap anywhere in committed history, so a new cue beginning with "The" can silently lose that word. Require at least two words and ~15 characters, and only anchor at committed head or tail; never strip a single common leading word.

5. **Handle shortened displays and dedupe ordering.** Remove the early return on `truncation`/empty pending at `content.js:445-450`; dispatch the new full display with its relation and let reconcile decide (`:408-415`). Move the `_lastDispatchedDisplay`/`lastSpokenDisplay` assignment (`content.js:364-365`) to after the dedupe early return (`:372`), so a dropped dispatch does not become the reference for later diffs.

6. **Treat zero-overlap cue changes as replacements, not appends** (`transcript_controller.js:343-383`). When there is no overlap between pending and the new residual, **replace the stale pending with the new residual** (latest observation wins) and never commit it immediately — the new internal timer from item 3 decides commitment after stability. Chosen over flushing: committing unverified text risks speaking wrong words (G2), which is worse than losing one uncommitted fragment. `:371-379` currently concatenates unrelated passages without resetting `firstSeen`.

7. **Stop full-text "genuine repeat" commits** (`transcript_controller.js:468-482`). Only commit a residual; require the new words not be a prefix of already committed words, so the same caption at a later cue time cannot duplicate the whole phrase.

8. **Treat audio failure as failure.** `sync_controller.js:647-661` calls the same `done()` for `onended`, `onerror`, and a rejected `play()`. Split them: success marks completed; error/rejection restores ducking, uses the segment's existing `retries`/`maxRetries` fields (`transcript_controller.js:622-623`) with a cap of 2 attempts and a short delay, then calls `markFailed` and records the reason. There is **no general retry path today** — `retryCheckpointBuffer()` (`sync_controller.js:1735`) is checkpoint-specific and unsuitable here — so this is a small new method, deliberately bounded, not an expansion of the checkpoint buffer.

9. **Backpressure instead of silent drops.** `sync_controller.js:1189-1194` shifts out the oldest queued segment at `MAX_QUEUE=8`. Prefer a bounded retry/delay or a higher cap with the existing memory ceiling; never silently lose a committed segment. Keep the change small and bounded.

### Phase 2: transition speed

10. **Stop clearing caches on language switch and forward seek.** `sync_controller.js:1013-1017` and `:1951-1957` clear both translation and TTS memory caches (and call async `PersistentCache.clear()` without awaiting). Cache keys already include language and backend (`:1598`, `:1668`), and generation invalidation already prevents stale *audio* from playing. Keep the caches; discard only old-language/old-generation *segments*. On language switch, keep the generation bump (it correctly stops old-language audio) but do not clear caches; guard `ch.language` so an identical storage write does not trigger any of it (`:993-1006`).

11. **Per-language translator and checkpoints.** `offscreen.js:37-38,74-127` keeps a single translator that must be recreated per language, with a 3 s timeout then IndicTrans2 fallback. Replace with a bounded per-language map and pre-warm the target language when the switch is initiated. **Scope call:** two small internal extension messages (SyncController → service worker → offscreen) are allowed for proactive warm-up; no new backend endpoints are added. Today `prepareCheckpoint()` is reachable only as a side effect of a `503 checkpoint_missing` response (`service_worker.js:177`), so proactive prepare needs an explicit message. Only Piper/checkpoint-missing paths pay for it, with a **single-flight guard per language** and cancellation on a new switch/seek; keep the existing 300 × 2 s poll bound and never start overlapping prepares.

12. **Fast forward seek without a cold transcript restart.** `flush(false)` (`sync_controller.js:1927-1977`) clears caches and resets `TranscriptController`. Keep the transcript reset (it belongs to a different source position) but keep the caches. **Do not promise an immediate cache hit at the seek target:** after `reset()` the next residual is full text while earlier segments cached a tail residual (`transcript_controller.js:328-329`, `sync_controller.js:1240-1245`), so keys usually differ. The real benefits are translator/checkpoint warmth, hits on previously dubbed regions (including backward seeks), and no cold restart of the caches. Changing cache keys to full caption text is out of scope. Keep the backward-seek promotion path (`:130-143`) exactly as is. Add a guard so old-generation audio is never promoted on a language switch.

13. **Optional, only after measurements:** on language switch, re-dispatch the last *unheard* committed phrase in the new language immediately instead of waiting for the next stability commit. Cap to one segment and ensure it cannot re-speak audio already heard. If this cannot be made unambiguous, drop it.

### Decisions made during builder review

These were ambiguous in the first draft and are now settled here as the designer's calls:

1. **Proactive warm-up is in scope** via two small internal extension messages, with a per-language single-flight guard and the existing poll bound. No new backend endpoints.
2. **Audio failures use a new bounded retry** on the existing segment `retries`/`maxRetries` fields (max 2), not the checkpoint buffer, which is checkpoint-specific.
3. **Zero-overlap cue change replaces stale pending** and relies on the stability timer; it does not flush/commit unverified text.
4. **Caption corrections never stop a playing segment**; only queued/in-flight segments are cancelled, so no already-heard audio is cut off mid-word.
5. **Forward seek keeps caches for warmth and replay of previously dubbed regions**, not for a guaranteed first-frame hit at the seek target; cache-key changes are out of scope.

### Verification

- Run the full working-tree suite (`npm test`, ~816 assertions) before and after; the baseline must stay green.
- Add tests for: the UI-filter fix (ordinary sentences containing `like`/`about`/`cc` are dispatched), the caption-correction path (only the corrected segment is cancelled; generation unchanged; already-committed words still played), the internal commit timer (short cue commits by 2 s), anchor behavior ("The" not dropped), and audio-failure accounting.
- Add tests for: caches retained across language switch and forward seek, per-language translator reuse, and that generation still discards old audio.
- Do not claim real-browser accuracy. `test_browser_e2e.js` currently checks metrics only; extending it to compare spoken words is a separate piece of work, and the backend must be running for it.

## What is left to the builder

The exact code edits, the id→segments map design, timer cleanup discipline, the shape of the per-language translator map and its bound, test implementation, and the decision on item 13. The builder should preserve all uncommitted work and keep changes surgical; if any item turns out to require a broader rewrite, stop and report rather than expanding scope.
