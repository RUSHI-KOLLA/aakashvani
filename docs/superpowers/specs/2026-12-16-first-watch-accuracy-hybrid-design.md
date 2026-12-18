# First-watch accuracy — hybrid design (prefetch + live cascade)

Date: 2026-12-16
Status: design only. No product code changed, nothing committed.

## Intent and why

The user wants as much dubbing accuracy as possible on the **first watch** of a YouTube video, not only on replay. The existing `docs/superpowers/plans/2026-12-13-cue-clock-dubbing.md` established the honest bound: YouTube gives no caption timeline at page load, so a purely reactive first-watch dub trails speech by the MT+TTS+stability latency (measured 1.4–3.9 s). The chosen direction is a **hybrid**:

1. **Prefetch path:** obtain the full timed transcript before/at playback through a pluggable transcript provider, seed the existing cue timeline, and let the existing replay machinery schedule the dub exactly.
2. **Live cascade path:** always available, with low-latency improvements to caption commitment and the existing tab-audio ASR fallback, so uncaptioned videos and prefetch failures still dub reasonably.

Research grounding (GitHub API, 2026-12-16): direct YouTube caption fetch remains gated (`timedtext` 0 bytes; `yt_dlp` `Precondition check failed` / PO-token), so prefetch needs a separate provider, not YouTube endpoint scraping. Prior art reviewed: LocalDub, Lumeo, Avorythm, WhisperLiveKit, Realtime Subtitle, Hibiki/StreamSpeech. Streaming speech-to-speech models (Hibiki etc.) are not Indic-ready and are out of scope.

## Baseline and prerequisite

**Baseline is the current working tree, not committed `HEAD`.** It already contains:

- `extension/src/popup/cue_timeline.js`: per-video cue recorder, IndexedDB persistence, replay gating (`hasTimeline()`).
- `sync_controller.js`: `_timelinePump()` force-commits replay cues up to a 60 s horizon, queue cap 6, `fixedStart` exact scheduling; speculative translation/TTS cache; adaptive catch-up; bounded late policy.
- Opt-in tab-audio ASR fallback: popup toggle → `tabCapture` → offscreen 16 kHz PCM → 2.0 s WAV chunks → `POST /api/v1/asr` (faster-whisper) → `ASR_RESULT` → same transcript reconciliation. Activates only after captions are stale for 8 s.
- Transcript stability gates: `MIN_STABILITY_MS=300`, `MAX_STABILITY_MS=2000`, `HARD_CAP_STABILITY_MS=4000`, `MIN_PHRASE_WORDS=6`.

Prerequisite before implementation: **snapshot the working tree** (WIP commit or patch) and review modified files. The design changes nothing; the snapshot needs explicit approval.

## Goals

- **G1 — prepared first watch:** when a timed transcript is available, the dub is scheduled at cue times like replay; from the second cue onward, target |playback start − cue start| ≤ 250 ms on the existing fixture and on a captioned YouTube test.
- **G2 — better live first watch:** median first-cue lateness for captioned YouTube videos drops from the measured 2.5–4 s range to ≤ 2 s without changing correctness invariants; punctuated phrases can start earlier.
- **G3 — uncaptioned videos dub:** when the user enables ASR, dubbing starts within ~2 s of speech instead of waiting the current 8 s stale-caption threshold.
- **G4 — honest fallback:** prefetch failure, provider outage, transcript mismatch, or no transcript never blocks live dubbing; every failure is surfaced, never faked.
- **G5 — preserve existing work:** no uncommitted edit is overwritten; accuracy fixes (targeted invalidation, bounded retries, commit timer, anchor hardening) stay intact.

## Non-goals

- No voice cloning, timbre matching, or streaming speech-to-speech translation models.
- No YouTube endpoint scraping, PO-token circumvention, or player-network interception.
- No full non-monotonic/retractable transcript; committed words are never re-spoken or unsaid.
- No automatic video pause/delay to “buy” synthesis time.
- No new backend framework; reuse FastAPI and existing services.
- No claim of real-browser accuracy without a measured browser run.

## Anti-goals (what would make this a failure)

- Prefetch silently calls a third-party service or sends the user’s URL without an explicit opt-in.
- A wrong/stale/mismatched transcript is dubbed instead of falling back to live captions.
- Duplicate or dropped speech introduced by combining ASR with DOM/TextTrack captions.
- Unbounded queue/cache growth, or chipmunking beyond the existing 1.3× catch-up / 1.8× fit caps.
- Regressing the existing ~816-assertion unit suite or the replay E2E probe.

## Constraints

- Chrome MV3 extension; `tabCapture` requires a user gesture (popup), so ASR remains opt-in.
- Local-first defaults: Chrome Translator → local IndicTrans2 → optional Sarvam; Piper local TTS. No new cloud translation dependency.
- Backend is Python FastAPI at `127.0.0.1:8000`; optional dependencies are installed explicitly (`requirements-asr.txt`).
- Current ASR chunks are 2.0 s WAV, base64 JSON, 20 s timeout, no word timestamps consumed by the extension.
- Existing metrics (`segmentStartVsVideoMs`, `latenessMs`, prefetch stats, sync ledger) are the source of truth for improvement claims.

## Approaches considered

**A. Prefetch-only.** Always fetch a full transcript through a hosted provider and dub from it. Rejected as the sole approach: third-party dependency, ToS/privacy gray area, no transcript for uncaptioned videos, and provider outage would disable dubbing entirely.

**B. Live cascade only.** Improve streaming ASR, partial translation, and scheduling without prefetch. Rejected as the sole approach: it cannot beat the information bound (words not yet spoken cannot be translated), and uncaptioned ASR quality/timing is worse than a real transcript.

**C. Hybrid (chosen).** Prefetch upgrades the video to replay-like exactness when a transcript exists; the live cascade remains the universal fallback. It reuses the existing `CueTimeline`, `_timelinePump`, ASR ingestion, and metrics instead of introducing new engines.

## Decisions — how it gets built

### Phase 0: baseline and measurement (no behavior change)

1. Snapshot the working tree with explicit user approval.
2. Extend first-watch instrumentation only:
   - record provider/source (`dom`, `texttrack`, `asr`, `timeline`, `prefetch`) and fetch latency in the existing metrics report;
   - add a deterministic replay-probe case for “prefetched first watch” using the local fixture;
   - capture the current first-watch lateness histogram on the captioned YouTube test video before any tuning.
3. Do not tune constants yet; the benchmark drives Phase 4.

### Phase 1: transcript provider abstraction (backend)

4. Add `POST /api/v1/transcript/fetch` with body `{ videoUrl?, videoId?, captionUrl?, captionText?, targetLang? }` and an explicit provider registry. The endpoint is **disabled by default** and returns 503 with a stable code (`transcript_provider_disabled`) until configured or a direct caption payload is supplied.
5. Provider interface returns normalized cues `{ start, end, text, language? }` plus `{ videoId, sourceProvider }`. Normalize VTT, SRT, and json3 into this shape; strip `[Music]`/note glyphs; sort and clamp; cap cue count and text length.
6. Ship two provider kinds first:
   - `direct`: a user-supplied VTT/SRT URL (`captionUrl`, fetched by the backend with http(s)-only allowlist, size cap, timeout, and no redirects to other hosts) or raw caption text (`captionText`). No third party. This is the usable prefetch path in this change.
   - `hosted`: one vendor behind `TRANSCRIPT_PROVIDER_API_KEY`, selected by the user before use. Vendor choice remains a later user decision; the code must not hard-code a vendor without that decision.
7. Explicit failures only: timeout (≤ 10 s), size cap, provider error, unsupported video, empty transcript. No automatic retry beyond one. Keys live in backend env, never in extension storage.
8. Add `GET /api/v1/transcript/status` mirroring `/api/v1/health` so the popup can show provider state.

### Phase 2: prefetch seeding and verification (extension)

9. Add a popup section **“First-watch accuracy”** with:
   - opt-in **“Prefetch transcript for exact first watch (experimental)”**, default off;
   - inputs for a caption **VTT/SRT URL** or **raw caption text**, stored per video (`videoKey`);
   - explanatory copy: enabling may send the video URL or the pasted caption URL to the configured provider/backend; the backend fetches only user-supplied http(s) URLs.
   While enabled, `SyncController` sends `PREFETCH_TRANSCRIPT` once per video at attach with the stored direct payload; the service worker routes to the backend. No popup gesture is needed because no tab audio is involved, but the external call still requires this explicit setting. Toggle + copy is the consent affordance (user decision).
10. On success, `CueTimeline.seedPrefetched(cues, provider, videoKey)` stores the timeline with `prefetched: true` and marks it usable even before a reload. A **user-supplied direct caption is authoritative** and may schedule immediately. A **hosted/prefetched-from-unknown transcript is gated**: `timelineOwnsCaptions()` may become true, but no prefetched audio is scheduled until the verification gate passes.
11. **Verification gate:** compare the first N observed DOM/TextTrack captions against the gated prefetched cues (normalized text, ±0.5 s timing). On match, release scheduling. On mismatch, discard the prefetched timeline, log a warning, and stay in live mode. If no captions are ever observed (uncaptioned video), a gated hosted transcript is never released; the live ASR path remains available. A wrong transcript must never be dubbed.
12. **Coverage hand-back (designer call):** a prefetched timeline owns captions only within `[firstPrefetchedCue.start, lastPrefetchedCue.end + 10 s slack]`. Beyond that window, or after the last prefetched cue, `content.js` resumes normal DOM/TextTrack live ingestion. A partial transcript must never silently drop the video tail. Add a unit/E2E case for a short prefetched transcript followed by live captions.
13. Persist prefetched timelines with the existing LRU; a provider failure leaves the live path untouched.

### Phase 3: prepared scheduling (extension)

14. Extend `_timelinePump()` to prepare while the video is paused: bounded horizon (90 s) and queue (12), no audio playback. `enqueue()` currently pumps only when the video is playing; add a prepare-only mode so prefetch can synthesize before the user presses play.
15. Keep existing `fixedStart` exact scheduling and chain constraints. Do not bypass the scheduler or create a second playback path.
16. If cues are not ready by their target, the existing late policy applies (reschedule, bounded fit rate). Prefetch should reduce, not remove, late segments.

### Phase 4: live cascade improvements (extension + ASR)

17. **ASR first-caption path:** when ASR is enabled and no usable caption has been observed within `ASR_FIRST_CAPTION_MS` (target 1500 ms), activate capture instead of waiting `ASR_FALLBACK_MS=8000`. Keep the opt-in toggle and the existing stop-on-caption-recovery logic.
18. **ASR chunk latency:** benchmark 1.0 s chunks with 0.25 s overlap against the current 2.0 s chunks using the existing caption-health traces. Choose the smaller chunk only if word accuracy and dedupe remain green; otherwise keep 2.0 s. No new ASR engine in this change.
19. **ASR timing:** include the chunk wall-clock send time in `ASR_CHUNK`/`ASR_RESULT`; estimate the chunk’s video-time start on receipt and pass it as `startTime` instead of stamping the late `video.currentTime`. Measure and report ASR timing error; do not claim exact ASR sync.
20. **Commit-latency tuning:** use `test_benchmarks.js` to evaluate lowering `MAX_STABILITY_MS` toward 1500 ms and `HARD_CAP_STABILITY_MS` toward 3000 ms, and to validate any `MIN_PHRASE_WORDS` change. Ship only values that show no word-loss/duplication regression on the encoded traces. Phrase-boundary commits stay as they are.
21. **Speculative cache:** keep the existing single-flight speculative translate+TTS; extend its cache-hit metric to show how often committed segments hit a speculative entry. Do not add multi-flight speculation yet.

### Phase 5: verification and rollout

22. Unit tests for: provider normalization (VTT/SRT/json3, music stripping, caps), provider-disabled/timeout/errors, prefetch seeding and reload persistence, mismatch discard, coverage hand-back, prepare-while-paused bounds, ASR timing estimation, and the chosen stability constants.
23. Extend `test_replay_probe.js` with a prefetch pass: seed a fixture transcript, play once, assert cue starts within 250 ms and no duplicate/dropped cues; include a mismatch case and a partial-coverage hand-back case.
24. Manual measurement before/after, run by the implementer with headful Playwright from this machine: captioned YouTube test `iG9CE55wbtY` (TED) and one uncaptioned video supplied by the user (ASR enabled). Report first-cue lateness, median segment lateness, sync-miss rate, and prefetch fetch time. If YouTube is unreachable or bot-walled from this machine, report that and fall back to fixture-only tuning; never claim YouTube numbers that were not measured. Numbers are required before any “faster” claim.
25. Feature flags: `prefetchTranscript` default off; ASR stays opt-in. Roll out behind these flags; no silent behavior change for existing users.

## Verification

- `npm test` stays green; add the new unit tests above.
- `npm run test:e2e` stays green. Note: it currently runs `test_browser_e2e.js`, **not** `test_replay_probe.js`. During implementation, wire the replay probe into a separate npm script (e.g. `test:replay`) and include it in `test:all`, so the prefetch E2E case is actually run.
- Backend tests for the transcript router/providers with mocked upstream responses.
- Manual YouTube measurement is mandatory for latency claims; deterministic VM tests never count as browser accuracy.

## Calls made during builder review

1. **Coverage hand-back is required** (Phase 2 item 12): prefetched timelines own captions only within their coverage + 10 s slack, then live DOM/TextTrack ingestion resumes. Partial prefetch must never silently drop the video tail.
2. **Replay-probe wiring is part of verification:** `npm run test:e2e` does not currently run `test_replay_probe.js`; the implementation must add a separate script and include it in `test:all`.
3. **Gating policy (user decision):** hosted/unknown prefetched transcripts are gated until the first observed caption verifies; user-supplied direct captions are authoritative and may schedule immediately. Uncaptioned videos never release a gated hosted transcript.
4. **Direct provider ships with user UI (user decision):** popup URL/text inputs and per-video storage are in scope for this change; the backend fetches only user-supplied http(s) caption URLs.
5. **Consent (user decision):** the opt-in toggle plus explanatory copy is sufficient; no extra first-enable confirmation.
6. **Measurements (user decision):** the implementer runs headful Playwright measurements from this machine on the TED captioned video and a user-supplied uncaptioned video; fixture fallback is allowed only if YouTube is unreachable, and must be reported honestly.

## Resolved user decisions

1. **Prefetch gating:** gate until verified (recommended option chosen).
2. **Direct provider UI:** ship paste UI now (recommended option chosen).
3. **External-call consent:** toggle + copy; backend may fetch user-supplied http(s) URLs (recommended option chosen).
4. **Manual measurements:** implementer runs them (recommended option chosen).

## Still open

1. **Hosted transcript vendor:** which provider, if any, should the `hosted` kind use? It is deferred; only `direct` captions and the provider interface ship in this change.
2. **Uncaptioned measurement video:** the user must supply a YouTube URL with no captions before Phase 5 manual measurement.

## What is left to the builder

Exact code edits, provider implementation details behind the interface, ASR chunk size after benchmarking, stability constants after benchmarking, the mismatch-comparison window, and test implementation. Preserve all uncommitted work; if any phase requires a broader rewrite, stop and report rather than expanding scope.