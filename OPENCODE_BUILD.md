# AakashVani V2 | OpenCode implementation brief

You are the implementing engineer. Build and test the lightweight local dubbing upgrade in this checkout. Start with phase 1 and continue in order. Implement working changes, run tests and document results. This brief supersedes OMP_BUILD.md for V2. The original working checkpoint is cba24b0 on dubbing-fixes. Work on a new local branch such as lightweight-v2, or resume it if already created. Preserve unrelated work. Do not push or publish without permission.

## Product and constraints

English video to natural spoken Telugu and Hindi, including two-person podcasts and live news. Target an 8 GB CPU laptop. No required paid services, GPU or external inference. Keep existing supported languages, consent, cloud opt-in, replay and direct playback working. Never send audio, transcripts, credentials or local settings to a remote model for debugging. Use synthetic fixtures and authorized evaluation material. Keep model weights and recordings out of Git.

Aim for under 1 GB incremental memory and under 750 MB installed for one fully offline language with two voices. These are goals. Count runtime libraries, models, browser downloads and caches separately. Do not claim savings from leaving dependencies out of the count. Favor accurate dialogue over smaller files. No framework rewrite unless profiling justifies it.

Read README.md, docs/PODCAST_UPGRADE_RESULTS.md, docs/PODCAST_TRANSLATIONS.md and docs/LAUNCH_REVIEW.md. Inspect package.json and current code before editing. Keep a short docs/V2_PROGRESS.md with completed steps, files, commands, outcomes, blockers and the next action. Update after each phase so a fresh OpenCode context can resume. Where an experiment fails, preserve the working default and continue independent tasks.

## 1. Measure and fix playback first

The prior ten-minute synthetic run measured 1,162 MB median incremental PSS, 1,265 MB sampled peak. Buffering failed around 285 seconds. Three slots disappeared and direct playback had 3.736 seconds median absolute start error. Recovery changes landed after measurement. Repeat before changing models.

- Inspect extension/src/popup/video_buffer.js, sync_controller.js, metrics_collector.js and extension/tests/e2e/podcast.cjs. Record actual cue starts in bounded counters independent of scheduler resets. Track fallback reason, mode transitions, missing turns, duplicates, decoder stalls, deadline misses and delay. Do not log dialogue.
- Reproduce a stall with a deterministic test. Keep source and presentation timestamps separate. Schedule against the displayed video clock. Use ready future timed captions when available. Keep bounded compressed buffering for live sources without lookahead. Prevent silent drops, stale playback after seeks and cross-video contamination. Prefer a timed subtitle when speech misses its deadline.
- Verify pause, resume, playback rate, seek, source switch, language switch, Off cleanup and long playback. Never silently count fallback as successful sync.

## 2. Share the audio capture

Replace duplicate ScriptProcessor paths in live_speech.js and speaker_tracker.js with one AudioWorklet per active source. Downmix and resample once to mono 16 kHz. Use a bounded ring buffer with sample timestamps and independent consumers for speech detection, ASR, speaker embeddings and acoustic features. Use transferable buffers where shared memory is unavailable. Keep video recording independent. Release tracks and workers on shutdown. Test overflow, cancellation, caption handover and speaker-only mode. Skip ASR when reliable English captions exist.

## 3. Compare streaming English ASR

Add a selectable adapter alongside Faster-Whisper in backend/app/services/asr_service.py and the ASR router. Evaluate [Moonshine v2](https://arxiv.org/abs/2602.12241) Tiny Streaming first, then Small if needed. Verify [quantized builds](https://github.com/moonshine-ai/moonshine/blob/main/docs/models/accuracy.md), CPU compatibility, word timing and licenses. Maintain stream state per session. Use partial results for preparation and commit stable phrases once. Preserve repeated phrases by timestamp. Evaluate word error rate, proper nouns, Indian accents, noise, end-of-speech latency, CPU and PSS on identical clips. Retain Whisper when quality or word alignment regresses.

## 4. Test two voices in one model

Inspect existing Kannada support. Add optional ONNX [Indic Tiny TTS Telugu](https://huggingface.co/sulabhkatiyar/indic-tiny-tts-telugu) and [Hindi](https://huggingface.co/sulabhkatiyar/indic-tiny-tts-hindi) behind the existing synthesis interface. One model per selected language, two voice IDs. Pin revisions and hashes, review runtime and data terms, download only necessary assets on request. Keep Piper as fallback. Bound model sessions. Verify A-B-A assignment, identical text in both voices, cache isolation, mixed English terms, dates, numbers and pronunciation. Compare generated audio against Piper. Do not infer naturalness from character error rates alone.

## 5. Improve meaning and timing

Keep Chrome Translator where available and offline IndicTrans2 INT8 as fallback. Inspect utterance_assembler.js, contextual_translator.js, transcript_controller.js and offscreen.js. Group fragments at meaningful boundaries while respecting speaker changes and deadlines. Keep a short per-video history, glossary and speaker IDs. Never replay preceding text. Test agreement versus direction, joining versus logging in, questions, negation, names, currency and percentages in both languages.

Use measured durations per voice and language to estimate speech time before synthesis. When necessary, rank shorter faithful variants, then use modest pitch-preserving speed correction. Never truncate meaning to hit a deadline. Use source pauses and energy conservatively. See [duration-aware dubbing research](https://aclanthology.org/2023.iwslt-1.9/). Reserve specialized model distillation for a separate experiment with licensed examples and native-speaker corrections. No always-running LLM.

## 6. Package and verify

Offer one-language installs, lazy loading and idle release. Profile dependencies before introducing Rust, binary streaming or a [reduced ONNX runtime](https://onnxruntime.ai/docs/reference/operators/reduced-operator-config-file.html). Avoid deleting installed user models. Compare before and after on the same hardware. Keep alternatives opt-in until verified.

Use the existing setup and backend instructions. Run focused tests after each change and these checks before completion. The benchmark starts its own server. Run it separately from other heavy tests.

```bash
git diff --check
node extension/tests/test_podcast.js
xvfb-run -a npm run test:all
(cd backend && HF_HUB_OFFLINE=1 venv/bin/python -m pytest -q tests/test_engine_controls.py tests/test_podcast.py tests/test_speech_features.py)
(cd backend && HF_HUB_OFFLINE=1 venv/bin/python tests/test_asr.py)
HF_HUB_OFFLINE=1 backend/venv/bin/python scripts/compare-dialogue.py
set -o pipefail
python3 scripts/benchmark-podcast.py 600 | tee /tmp/av-v2.log
python3 scripts/podcast-stats.py < /tmp/av-v2.log
```

Release targets include four hours without unplanned fallback, fewer than 1% missing turns, at least 95% of starts within 250 ms of displayed speech and at least 95% correct speaker labels on representative labeled two-person conversations. Report intentional delay separately. Test novel dialogue in addition to the repeated synthetic fixture. Require native Telugu and Hindi listener review before claiming conversational accuracy. Report skipped tests, missing assets and unresolved licensing explicitly. Finish with exact launch commands, results and remaining risks.
