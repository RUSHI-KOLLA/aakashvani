# DECK_DEBUG_DATA.md — evidence for the "Debugging and Integration" slide

All line numbers are at HEAD (533ca4b, 2026-11-13). No source files were modified.

## Part 1 — The five best bug-fix stories

### 1. Double voice — two playback engines racing
- Commit: `533ca4b` 2026-11-13 "fix: route Piper back through TimelineScheduler — double voice root cause"
- Symptom: Two dubbed sentences played over each other while the video's original audio kept leaking through.
- Root cause: Commit `2fa57b5` routed Piper through a new streaming AudioPlayoutNode FIFO (TTS_STREAM → TTS_STREAM_CHUNK → push) that had no video-time gating; every committed caption fired its own concurrent TTS_STREAM and the chunks of multiple streams interleaved in one shared buffer. Sarvam's TimelineScheduler path was fine — it plays one segment at a time at a video-synced targetStart and ducks the original (message quotes this reasoning verbatim: sync_controller.js:1565-1572).
- Fix: Both backends unified on TTS_ONLY → scheduler.addSegment; the TTS_STREAM dispatch branch was deleted (retained handlers only).
- Files: extension/src/popup/sync_controller.js:1563-1575 (unified routing decision), extension/src/popup/sync_controller.js:1588 (TTS_ONLY send)
- Test added: extension/tests/test_processline_lifecycle.js:321 — `'one TTS_ONLY request for piper'`; :323 — `'no TTS_STREAM request (Piper no longer streams)'`

### 2. Every DOM caption shared one ID — only the last line ever played
- Commit: `ac0d5a5` 2026-10-28 "Fix DOM caption ID collision causing repeated corrections and audio cutoffs"
- Symptom: On pages without timed tracks, each new caption cut off the previous one mid-sentence, and only the final caption was ever heard.
- Root cause: makeUntimedCaption called `_hashCaptionKey(0, 0)` without text, so all DOM captions hashed to the same ID (`dom-untimed-gsm0o8`); each new caption was classified as a "correction" of the previous one and invalidated it.
- Fix: Include text in the hash only for untimed DOM captions; TextTrack cues still omit text so incremental cue growth ("H" → "He" → "Hello") keeps a stable ID.
- Files: extension/src/popup/content.js:87-90 (_hashCaptionKey with text param), extension/src/popup/content.js:119-124 (makeUntimedCaption passes text)
- Test added: NOT FOUND — existing suites re-run (commit message: "test_adversarial.js 100/100, test_behavioral.js 10/10, test_tts_routing.js 9/9")

### 3. Content sent fragments, controller expected full sentences — plus the late-policy flip-flop
- Commit: `4e655b0` 2026-11-02 "Fix double voice, repeated words, skipped speech, and late-segment issues in AakashVani dubbing pipeline."
- Symptom: Repeated words ("firmly on the Uttar Pradesh on the Uttar"), double voice, speech skipped, and valid segments silently discarded when the pipeline ran a few seconds behind.
- Root cause: content.js sent delta fragments to TranscriptController.reconcile(), which expected full captions — relation='replace' overwrote accumulated text and dropped confirmed words; cue-change logic found no overlap between the previous tail and the new head; after a commit the stability timer was not reset, so max-wait fired immediately. Separately, LATE_POLICY='drop' discarded valid late segments.
- Fix: content.js dispatchState() sends full displayText to ingestCaption(); word-level overlap and suffix detection added; late policy changed to 'reschedule' with MAX_RESCHEDULE_DELAY=8s and an originalTargetStart field so lateness is measured against the original video timeline, not the rescheduled one.
- Files: extension/src/popup/transcript_controller.js (reconcile/overlap), extension/src/popup/sync_controller.js:331 (originalTargetStart), extension/src/popup/sync_controller.js:393 (MAX_RESCHEDULE_DELAY=8.0), extension/src/popup/content.js (dispatch full text)
- Test added: extension/tests/test_word_loss_regression.js (new, 33 assertions per commit message); e.g. :314 — `'no reschedule with drop policy'`

### 4. A `var` inside an if-block killed the entire content-script pipeline
- Commit: `45597fe` 2026-11-13 "fix: audio_playout.js SyntaxError in browser — hoisted var JitterBuffer collided with class binding from jitter_buffer.js"
- Symptom: In the real browser, content.js logged '[AakashVani] sync controller missing' and captions never reached the dubbing pipeline; the same code worked in Node tests.
- Root cause: `var JitterBuffer` inside the Node-only if-block hoists to script scope; in the Chrome isolated world, jitter_buffer.js (loaded first per manifest order) had already created a lexical `class JitterBuffer` binding → "Identifier 'JitterBuffer' has already been declared" SyntaxError at parse time, so audio_playout.js never executed, AudioPlayoutNode was never defined, and SyncController._initPlayout failed (sync_controller.js:1034-1039).
- Fix: Resolve the implementation through a hoist-free `const` ternary (require() in Node, the existing global class in the browser).
- Files: extension/src/popup/audio_playout.js:6-14
- Test added: NOT FOUND (fix verified by browser-world vm simulation + existing suites; commit message: "test_audio_playout 37/37, test_jitter_buffer 95/95"). Chain of same-day attempts: `ad3c388`, `da34b51`, `5bdb982`, then this root-cause fix.

### 5. Kannada users heard Georgian
- Commit: `42c5e10` 2026-10-28 "Fix Piper language-to-voice correctness: remove Georgian voice mis-mapped to Kannada"
- Symptom: A video being dubbed into Kannada (kn-IN) was spoken in Georgian — nobody noticed until the voice mapping was audited.
- Root cause: kn-IN was mapped to `ka_GE-natia-medium`, whose config.json language.family='ka' (Georgian); rhasspy/piper-voices has no 'kn' directory at all.
- Fix: Removed the kn-IN → ka_GE mapping (kn-IN now explicitly unsupported, like ta-IN) and added a voice_config() helper that reads a voice's config.json so language.family can be verified programmatically instead of by trust.
- Files: backend/app/services/piper_models.py:43-48 (PIPER_VOICES without kn-IN), backend/app/services/piper_models.py:84 (voice_config)
- Test added: backend/tests/test_piper.py:58 — `def test_piper_language_voice_mapping_correctness()` (asserts each voice's config language.family matches the app language code)

**The one bug that represents how this project was debugged: `533ca4b` (double voice).** The debugging arc is the project's signature: three symptom-level fixes in one day (`44bd818` tabId registration, `2484571` duration=0, `32ea8a1`/`6465ebd` duck timing), then a root-cause analysis that concluded the architecture choice itself was wrong and reverted to the path that already worked — with the reasoning written into the commit message and pinned as a comment at the fix site (sync_controller.js:1565-1572).

## Part 2 — The module boundary

Two modules (the split is stated by the manifest, not inferred): extension/src/manifest.json:13 declares `background: { service_worker: "popup/service_worker.js" }`; manifest.json:14-23 declares the content_scripts list.

- **Module A — Content-script world (capture, reconcile, translate, play out):** extension/src/popup/content.js, sync_controller.js, transcript_controller.js, jitter_buffer.js, audio_playout.js, persistent_cache.js, metrics_collector.js, popup.js
- **Module B — Background service worker (synthesis transport, proxies to the FastAPI backend over HTTP):** extension/src/popup/service_worker.js, extension/src/offscreen.js

The exact object crossing the seam — the `TTS_ONLY` chrome.runtime message:
- Constructed: extension/src/popup/sync_controller.js:904 (`{ type: 'TTS_ONLY', text: translated, language: lang, backend, apiKey }`), also :1588 and :1657
- Consumed: extension/src/popup/service_worker.js:391-402 (handler reads msg.text, msg.language, msg.backend, msg.apiKey; responds `{ ok, audio (base64), duration, provider, request_id, language_code }`)
- Return leg of the streaming protocol (now retained-but-undispatched): `TTS_STREAM_CHUNK` `{ type, pcm16, sampleRate, channels, chunkIndex }` constructed at service_worker.js:222-229, consumed at sync_controller.js:1024-1025 → _playStreamingTtsChunk (:1698); `TTS_STREAM_END` `{ type, totalDuration, chunkCount }` constructed at service_worker.js:207/235, consumed at sync_controller.js:1027-1028 → _finalizeStreamingTts (:1719)

Bugs evidenced at this seam (module A vs module B disagreed or duplicated work):

| What went wrong | Resolved by |
|---|---|
| Service worker synthesized streaming audio but never forwarded it to the content script — service workers cannot play audio; nothing was heard | `8970041` (forward stream to content script for playback) |
| Service worker didn't know which tab to send chunks to — REGISTER_YOUTUBE_TAB registered without the sender's tab id | `44bd818` (use sender.tab.id; service_worker.js:443-446) |
| TTS_STREAM handler crashed — getActiveTab() was never defined | `d1207bc` |
| totalDuration was never accumulated in the chunk loop → TTS_STREAM_END reported duration 0 → sync_controller's validation (duration>0 && chunks>0) rejected good audio | `2484571` (service_worker.js:219-221) |
| Content script accepted empty/invalid stream data as success | `010a460` (validate before accepting) |
| Streaming failure left silence — no fallback path | `9a8a829` (fallback to regular TTS on stream failure) |
| Streaming path never ducked the original video → original voice played over the dub | `32ea8a1` |
| Duck fired only after the await resolved — i.e. after the whole stream had played | `6465ebd` (duck driven by AudioPlayoutNode playback activity) |
| Consumer side was dead on arrival in the browser: hoisted `var JitterBuffer` in audio_playout.js collided with the class binding from jitter_buffer.js loaded earlier per manifest order → whole file SyntaxError → AudioPlayoutNode undefined → "sync controller missing" | `45597fe` (audio_playout.js:6-14) |
| The two playback paths (streaming AudioPlayoutNode FIFO vs TimelineScheduler) duplicated the playout role; concurrent TTS_STREAMs interleaved in one shared buffer with no video-time gating → double voice | `533ca4b` (Piper re-routed through the scheduler; sync_controller.js:1563-1575) |
| Wrong tab targeting for streaming TTS | `1362b94` |

Adjacent seam (extension ↔ FastAPI backend over HTTP, service_worker.js:120-131 → /api/v1/tts/piper): the extension asked for kn-IN and the backend served a Georgian voice (`42c5e10`); engine-url format and 401/503 handling were hardened at the same boundary (`c39926e`).

## Part 3 — Numbers for the slide

- Total commits: **63**. First: `3afbf12` 2026-08-30. Last: `533ca4b` 2026-11-13.
- Node test files in extension/tests: **20** (19 .js + 1 .cjs). Current run (`node <file>` per file, this environment, Node v20.20.2):

| Suite | Pass | Fail |
|---|---|---|
| test_adversarial.js | 103 | 0 |
| test_jitter_buffer.js | 95 | 0 |
| test_transcript_controller.js | 90 | 0 |
| test_caption_pipeline.js | 66 | 0 |
| test_translation_mode.js | 44 | 0 |
| test_asr_fallback.js | 47 | 0 |
| test_metrics.js | 34 | 0 |
| test_sarvam_api_key.js | 33 | 0 |
| test_processline_lifecycle.js | 32 | 0 |
| test_persistent_cache.js | 31 | 0 |
| test_recovery_latency.js | 28 | 0 |
| test_ratechange.js | 26 | 0 |
| test_regression_live_logs.js | 25 | 0 |
| test_tts_routing.js | 18 | 0 |
| test_audio_playout.cjs | 37 | 0 |
| test_behavioral.js | 9 | 0 |
| test_benchmarks.js | — (benchmark table, no assertions; exit 0) | — |
| test_word_loss_regression.js | 23 | **10** (late-segment discard / bounded-recovery assertions) |
| test_transcript_regression.js | — (crashes: FATAL TypeError at test_transcript_regression.js:115, BUG 4; exit 1) | — |
| test_browser_e2e.js | — (crashes: Cannot find module './fixtures/server.js'; exit 1) | — |

Totals: **741 assertions passed, 10 failed** across 17 fully-running suites; 1 suite fails 10/33; 2 suites crash before reporting.

- Timing/cache constants changed by fixes (before → after):
  - `LATE_POLICY`: 'drop' → 'reschedule' in `4e655b0` → back to 'drop' in `a34cd03`. HEAD value 'drop' at sync_controller.js:389.
  - `MAX_RESCHEDULE_DELAY`: absent → 8.0s, `4e655b0`; HEAD sync_controller.js:393.
  - Phrase commit gate: `wordCount >= 4 || phraseBoundary` → `wordCount >= MIN_PHRASE_WORDS(6) || phraseBoundary`, `fdf2835` (semantic SOV gating); HEAD transcript_controller.js:27.
  - `LATE_AUDIO_THRESHOLD` = 8.0s and `AUDIO_LEAD` = 0.3s, introduced with ready-time scheduling in `9fe8939` ("Ready-time scheduling + speculative translation: cut 3-5s latency"); HEAD sync_controller.js:378, :382. `READY_LEAD` = 0.5s, sync_controller.js:286.
  - Streaming TTS claimed a 62% latency reduction at introduction: `dbbe1a5` (later retired as the active path by `533ca4b`).
