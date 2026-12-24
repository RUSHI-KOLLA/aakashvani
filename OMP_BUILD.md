# OMP task — build the lightweight AakashVani podcast upgrade

Implement this in the current checkout. Make the code changes, run the tests, measure the result and update the documentation. A plan alone is insufficient. Preserve existing work, including untracked files. Read README.md, docs/LAUNCH_REVIEW.md and any applicable repository instructions first. Check git status and inspect the actual code before editing. Do not reset, clean, overwrite unrelated changes, commit or push.

## Product goal

Make English podcasts sound conversational in Telugu and Hindi. Keep a consistent, clearly different synthetic voice for each of two people through a conversation. Start with English to Telugu and repeat the checks for Hindi. Preserve the other languages and existing direct and buffered playback modes.

- Use local CPU inference, free tools and no required keys, subscriptions or paid services. Keep existing cloud features opt-in. Never silently switch to cloud. No LLM, Ollama, GPU requirement or voice cloning in this phase.
- Aim for less than 2,000 MB of combined incremental steady-state RAM on an 8 GB Linux laptop with one video tab and an 8-second buffer. This is a target to measure. The previous roughly 934 MiB figure covered the backend alone. Report peak usage separately.
- Preserve the 4, 8 and 12 second buffer choices and direct playback. Do not increase the default delay to hide slow inference. Preserve Off, mute, volume restoration, replay privacy, seek, language changes, ads, switching videos and stale-response protection.
- Use small, optional, verified model downloads. Record each model's exact repository, revision, license, size and SHA-256. Check redistribution rights separately for the runtime and each voice. Do not download unverified weights, commit binary weights or upload user audio, text or speaker profiles.

## 1. Fix sentence boundaries before translating

Trace both paths through extension/src/popup/content.js, live_speech.js, transcript_controller.js and sync_controller.js. Inspect backend/app/services/asr_service.py for word timestamps. The current recognition chunks can stop after three seconds. Treat that as a transport boundary, not proof that a sentence ended.

1. Add one bounded, testable utterance assembler after caption revision reconciliation or timed recognition and before translation. Preserve source start, end, cue IDs, speaker and generation. Reconcile repeated partial words by timestamp and source ID. Preserve intentional repetition.
2. Join fragments from the same speaker until a reliable sentence boundary, pause, speaker change or deadline. Never merge different speakers. Flush the final short phrase at end of media. Discard stale partials on navigation and seeks. Keep short replies such as “No” and “Right”.
3. Use the actual delayed playback clock and a rolling estimate of translation and synthesis time to decide how long to wait. Reserve enough time for speech generation. In direct mode use a short bounded wait. Never wait forever for punctuation. Do not speak speculative or superseded text.

## 2. Improve conversational translation without a heavy rewrite model

Inspect extension/src/offscreen.js, popup/service_worker.js, popup/sync_controller.js, backend/app/routers/translate.py and backend/app/services/local_translate_service.py. Chrome Translator is tried first in the local route, so changing only the backend can leave users hearing the old output.

- Translate complete thoughts using the installed translation engines. Compare Chrome and the local IndicTrans2 path on the same fixtures. Choose the better supported local path for this mode and expose the provider actually used.
- Keep the last two or three finalized turns with speaker IDs in memory per tab, video, source and target language. Use that context for concrete decisions such as joining a speaker's unfinished clauses, consistent names and recurring terminology. Demonstrate a case in tests where context changes the result. Do not assume an engine accepts a context parameter. Never concatenate prior turns and speak them again. If contextual translation is limited, document exactly what works.
- Prefer everyday spoken Telugu and Hindi. Preserve meaning, politeness, questions, names, quantities, dates, currency and negation. Avoid brittle global word substitutions. If an optional refinement fails, use the complete sentence translation.
- Include context and provider in translation cache identity where they affect output. Cover speculative work, retries and replay. Clear conversational state on video, language or generation changes. Respect disabled persistence.

## 3. Identify two speakers from the source audio

The current SyncController._delivery groups pitch levels. Piper changes pitch on one model. Captioned playback can stop ASR entirely. Solve speaker detection and voice selection as separate problems.

- Add an opt-in “Two speakers” mode. Explain that local speaker analysis uses original video audio even with captions enabled. Keep it off until selected. Turning it off must release analysis resources. Never enable transcription implicitly.
- Use one shared source capture. Inspect video_buffer.js and LiveSpeech.start(sharedStream). Clone only the needed audio track. Never capture the dubbed output or interrupt the rolling player. With captions, keep caption text and run only speaker analysis. Without captions, reuse the PCM already used for recognition when ASR is enabled.
- Evaluate a compact ONNX speaker embedding model such as a verified WeSpeaker export using the installed onnxruntime. Match its documented sample rate, feature extraction and normalization. Reuse existing speech detection where possible. Avoid adding a second large ML runtime.
- Use timed voiced windows and online cosine similarity clustering for up to two anonymous speakers. Calibrate thresholds on fixtures. Use confidence and continuity to avoid flips. Do not infer identity from gender, pitch alone, alternating turns or sentence order. Handle short, noisy or overlapping speech as uncertain. Do not claim overlapping speech separation.
- Align speaker changes to word timestamps where available. Keep labels stable across A → B → A and A → A → B. Scope state to a playback session. Ignore late results after seeks or navigation. Keep embeddings and raw audio out of logs and persistent storage. Bound queues, expire idle state and isolate concurrent tabs even for the same video.

## 4. Give each speaker a genuinely distinct voice

Inspect backend/app/services/piper_models.py, piper_tts.py, backend/app/routers/piper.py and the extension TTS request, retry and replay paths. The configured Telugu and Hindi routes currently have one Piper voice each.

- Verify availability of two distinct local voices per target language. Prefer a compact multi-speaker model with two verified speaker IDs or two separate compatible voice models. Validate the actual target language. Avoid loading and unloading a large model on every turn.
- Pass a stable speaker label and validated voice ID through assembly, translation, synthesis, the scheduler and replay. Include voice ID, model revision, language, provider and relevant timing options in all TTS cache keys. Identical words from A and B must use different voices. Store only anonymous cue labels when replay saving is enabled.
- If a second suitable voice or embedding model is unavailable, keep single-voice playback working. Show the limitation and setup instructions in the popup. Label pitch adjustment as experimental. Never describe it as a real second voice. Implement and test the routing independently of weight availability. Report any blocked language honestly.
- Keep the UI simple. Show actual readiness, selected voices, provider, buffering and any degraded state. No sensitive data in diagnostics.

## 5. Verify before reporting completion

Add automated regression tests to the existing suite. Do not weaken assertions to make tests pass. Run from the project root with a fresh backend on an unused loopback port. Leave any existing server alone. For example, if port 18973 is free, run the following in separate terminals or manage the test process with cleanup.

```bash
SARVAM_API_KEY='' HF_HUB_OFFLINE=1 backend/venv/bin/python -m uvicorn app.main:app --app-dir backend --host 127.0.0.1 --port 18973
```

```bash
AV_TEST_PORT=18973 xvfb-run -a npm run test:all
(
  cd backend
  HF_HUB_OFFLINE=1 venv/bin/python tests/test_asr.py
  venv/bin/python tests/test_telemetry.py
  venv/bin/python -m pytest tests/test_engine_controls.py tests/test_speech_features.py -q
)
git diff --check
```

Run new backend tests too. Use offline mode for installed models and report skipped live-model tests. Add a repeatable benchmark using permitted local or synthetic media.

| Check | Evidence to collect |
|---|---|
| Translation | Compare old and new output on at least 20 English turns per language, including split sentences, idioms, numbers, names, negations and pronouns. Record source and both outputs. Mark native listener review pending unless actually completed. |
| Speaker consistency | Use known A/B turns including similar pitches, repeated short replies, interruptions, identical words and a single speaker changing pitch. Report correct assignments, swaps, uncertain turns and distinct voice IDs. Separate mock routing from real model results. |
| Playback | Exercise captioned and uncaptioned video, 8-second buffer, direct playback, pause, seek, end of video, two tabs and A → B → A navigation. Report startup wait, median and p95 cue offset against the displayed player, drops and missed final words. Aim for at least 95% within 250 ms in the buffered fixture. |
| Privacy | Verify zero inference while Off, no paid requests in local mode, no stored audio or embeddings and no saved cues with persistence disabled. |
| Memory | Use the same clip, resolution, speed and fresh Chromium profile for a baseline with the extension disabled and the upgraded run. Sample total Chromium process-tree PSS and backend process-tree PSS for at least 10 minutes. Report backend plus incremental browser cost, steady-state median, peak, CPU, disk downloads and hardware. State if only RSS is available. |

If memory exceeds the target, profile first. Bound caches, reuse sessions, limit inference threads and unload idle models. Keep the best working implementation and disclose unmet targets. Do not remove speaker detection or lower translation quality silently to reach the budget.

## Deliverables

- Working code, tests and a reproducible benchmark in the repository.
- Updated README with install, run, enable, fallback and disable instructions.
- docs/PODCAST_UPGRADE_RESULTS.md with measured before/after results, test commands, model provenance, failed or skipped checks and remaining work.
- A concise final response explaining what works for Telugu and Hindi, how to turn it on, measured RAM and any limitations. Continue through implementation and verification without stopping after the plan.
