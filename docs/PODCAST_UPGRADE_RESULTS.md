# Podcast upgrade verification

## Scope

This is a local CPU preview for English to Telugu and Hindi. A small turn assembler and context rules run in the extension. Chrome translation and the local IndicTrans2 fallback retain the existing provider permissions. The two-speaker option adds source analysis and two distinct local Piper voices per supported language. Direct playback, delayed playback and replay remain separate.

## Model inventory

[Optional asset manifest and SHA-256 pins](../backend/app/services/podcast_models.py) · [Primary voice pins](../backend/app/services/piper_models.py)

| Role | Upstream file or card | Size on download | Provenance |
|---|---|---:|---|
| Embeddings | [WeSpeaker ResNet34](https://huggingface.co/Wespeaker/wespeaker-voxceleb-resnet34/blob/ff1ac5bca8ef11e90662b879aa923979e0bd277b/voxceleb_resnet34.onnx) | 26,534,127 bytes | Repository lists Apache-2.0. Input uses 80-bin log filterbanks and a Hamming window following the [WeSpeaker frontend](https://github.com/wenet-e2e/wespeaker/blob/master/wespeaker/cli/speaker.py). |
| Telugu A | [Maya](https://huggingface.co/rhasspy/piper-voices/blob/fec14c5593f04daee96577858146fbe02efa85b3/te/te_IN/maya/medium/MODEL_CARD) | 63,221,984 bytes plus config in pinned release | Card references IIT Madras IndicTTS terms. The tested machine already had an earlier Maya pair. Both revisions have separate pins. |
| Telugu B | [Venkatesh](https://huggingface.co/rhasspy/piper-voices/blob/fec14c5593f04daee96577858146fbe02efa85b3/te/te_IN/venkatesh/medium/MODEL_CARD) | 63,516,050 bytes plus 4,973-byte config | Card credits PravalX and lists CC BY 4.0 for the dataset. |
| Hindi A | [Pratham](https://huggingface.co/rhasspy/piper-voices/blob/fec14c5593f04daee96577858146fbe02efa85b3/hi/hi_IN/pratham/medium/MODEL_CARD) | 63,516,050 bytes plus 4,970-byte config | Card credits PravalX and lists CC BY-NC-SA 4.0 for the dataset. |
| Hindi B | [Priyamvada](https://huggingface.co/rhasspy/piper-voices/blob/fec14c5593f04daee96577858146fbe02efa85b3/hi/hi_IN/priyamvada/medium/MODEL_CARD) | 63,516,050 bytes plus 4,973-byte config | Card credits PravalX and lists CC BY-NC-SA 4.0 for the dataset. |

The optional download totals 153,576,173 bytes. The model cards describe training datasets. Commercial permission and redistribution rights for the weights, runtime, datasets and project remain unverified. No weights are distributed through Git. Review all terms before release.

## Quality review

The [comparison](PODCAST_TRANSLATIONS.md) evaluates 20 synthetic turns in each language. Both columns use the same cached local translator. The baseline processes the supplied fragments independently. The revised path assembles turns and applies lightweight English reply disambiguation. This isolates one change. It is not a comparison with a live Chrome translation model or a native-speaker rating.

- “Right.” becomes “అవును.” or “हां।” in agreement and “కుడివైపు.” or “दाहिनी ओर।” for direction.
- The June price example places the month and percentage inside the negated sentence. In the fragment baseline, the number and month appear after a complete sentence in Hindi.
- “Trickle down” in the tractor-sales example can still be mistranslated as a decrease. Idiomatic English remains a release risk.
- Real ONNX synthesis was exercised for A → B → A in Telugu and Hindi. The integration test checks distinct model sessions and reuse. A separate Chromium test uses mock embeddings to isolate voice routing for identical text, verify caption-only operation and verify opt-out.
- A local synthetic calibration probe used eSpeak voices en-us+m3, en-us+f3 and en-us+m2. Cross-voice cosine scores for m3 and f3 were around 0.09–0.22. Scores for m3 and m2 were around 0.58–0.79. The latter can merge into one profile. Similar voices, rapid interruptions, native listener ratings and real live streams remain unverified. The app cannot separate simultaneous speech.

## Reproduce

Use the setup in the [README](../README.md) and install the optional podcast models. Run these commands at the repository root with the backend running for the extension suite. The benchmark starts its own offline server on an unused loopback port. Linux, Python 3.12, psutil, FFmpeg, espeak-ng, Xvfb, npm dependencies and Playwright Chromium are required. The unit tests also use pytest.

```bash
xvfb-run -a npm run test:all
(cd backend && HF_HUB_OFFLINE=1 venv/bin/python tests/test_asr.py)
(cd backend && venv/bin/python tests/test_telemetry.py)
(cd backend && venv/bin/python -m pytest -q tests/test_engine_controls.py tests/test_podcast.py tests/test_speech_features.py)
HF_HUB_OFFLINE=1 backend/venv/bin/python scripts/compare-dialogue.py
python3 scripts/benchmark-podcast.py 600 | tee /tmp/av-podcast-run.log
python3 scripts/podcast-stats.py < /tmp/av-podcast-run.log
```

## Measurement method

The benchmark plays a generated 320×180, 15 fps video with four synthetic English turns repeated at four-second intervals. It launches two fresh Chromium profiles side by side, one with the extension disabled and one with local Telugu transcription, translation, speaker analysis and an 8-second buffer. A low-complexity picture and repeated dialogue favor the caches. This does not represent a high-resolution podcast with unique sentences.

Every five seconds the script reads Linux proportional set size for each process tree. Incremental memory equals the backend plus the enabled browser tree minus the baseline browser tree. Steady state excludes the first six samples. The peak is sampled. CPU is an approximate process-time difference in core equivalents. Background workload and shared mappings can affect the estimate. The player reports cue starts relative to its displayed clock. This excludes physical speaker delay, errors in word timing and the intentional wait behind live. Expected slots are scored separately to catch omitted phrases.

## Ten-minute CPU trial

On an i5-12450H with 7,603 MiB RAM, the backend used 1,067 MB median PSS. The baseline and enabled browser trees used 401 and 435 MB median PSS respectively. The median of the paired incremental measurements was **1,162 MB**, with a sampled peak of **1,265 MB** and about one extra CPU core. These numbers cover the whole local pipeline including the period in direct mode. They do not isolate the cost of adding a second voice to an existing installation.

| Playback mode at sample time | Starts logged | Median absolute start error | 95th percentile | Within 250 ms |
|---|---:|---:|---:|---:|
| Buffered | 67 | 15 ms | 23 ms | 67 |
| Direct | 79 | 3,736 ms | 4,406 ms | 0 |

The requested eight-second buffer measured 8.62 seconds median and 15.85 seconds maximum across 28 buffered reports. Between the 280 and 290 second reports the player fell back to direct playback. There were 146 logged starts in 149 complete four-second slots. All 146 matched the expected speaker label, with no duplicates. Slots 67–69 were missing around fallback. The final partial slot was excluded. A scheduler reset between polls can also remove a played cue from the log, so the three omissions cannot all be confirmed as audible losses. The app reported zero drops in this build.

After the trial, recovery was adjusted to accelerate during prepared gaps, request regular keyframes and count unplayed ready cues discarded on fallback. Unit tests verified the rate limits. A Chromium test forced a buffer failure and verified one queued cue was counted. The captions-only Chromium test also passed. The full ten-minute measurement predates these changes. Sustained sync under load remains a release blocker. Repeat the endurance test on the updated build and review actual Telugu and Hindi podcasts with native listeners before deployment.
