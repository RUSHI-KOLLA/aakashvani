# Real Playback Debug Report

Date: 2026-12-23
Branch: `dubbing-fixes` (all changes uncommitted, preserved)
Scope: two reported real-playback bugs on YouTube

1. Original English speech audible alongside the Telugu dub ("double voice").
2. YouTube player text such as `English (auto-generated)` / `Click for settings`
   being translated and dubbed.

Nothing in this report is inferred from mocked unit tests alone. Each claim is
tagged with the evidence that supports it.

## Method

- Isolated Chromium (Playwright persistent profile) with the unpacked extension
  from `extension/src`. The user's Chrome profile, Chrome process, backend on
  port 8000 and replay history were not touched.
- Real backend for translation + speech: an isolated instance on
  `127.0.0.1:8001` started with `backend/venv` (IndicTrans2 via `bhashantar`,
  Piper TTS). The user's backend on 8000 runs under system Python without
  `bhashantar`, so it cannot translate locally.
- Real YouTube video `f6rRweiRm1Y`, English auto-generated captions enabled
  through the player UI.
- Temporary bounded diagnostics (`extension/src/popup/trace.js`, ring buffer of
  800 events, console output only when `localStorage.AV_TRACE = '1'`) recording:
  caption raw/clean/dispatch/reject, transcript reject, segment commit, pipeline
  enqueue/duplicate, translation request/result, TTS request/result, scheduler
  add/wait/discard, audio play request/started/completed/failed, every
  duck on/off with before/after volume, video element set, pause/resume.
- Mixed-output measurement: a local fixture page
  (`http://localhost:8080/test-tone.html`) plays a 50 s video whose audio is a
  440 Hz tone, with WebVTT captions. The TTS endpoint was served by a local
  proxy that returns an 880/1000 Hz tone, so the original and dub are separable
  in the recorded mix. Chromium audio was routed to a dedicated `avcapture`
  null sink and `avcapture.monitor` was recorded with `parecord`. This captures
  the actual browser audio graph output, not an element property.

## Confirmed findings

### 1. Late segments could get an inverted playback window (fixed)

Evidence (runtime trace, before the fix):

```
scheduler.add seg-0-my0fcjwh targetStart=10.350014 targetEnd=7.589651
```

`_makeSegment()` set `targetStart = max(readyTime, captionTime)` but left
`targetEnd = caption.endTime`. When TTS finished after the caption had already
ended, `targetEnd < targetStart`. `_playSegment()` then computed a negative
remaining slot, forced maximum compression (1.12x) and corrupted the slot math
for following segments.

Fix: if `targetEnd < targetStart`, extend `targetEnd` to
`targetStart + audio duration` (bounded by the real audio duration).

Evidence after the fix (60 s YouTube run): 29 `scheduler.add` events, 0 with
`targetEnd < targetStart` (previously reproduced in the 90 s run).

### 2. The YouTube caption-track notice reached translation/TTS (fixed)

The player renders `English (auto-generated)` and `Click for settings` as extra
caption spans appended to real dialogue.

Before (HEAD baseline extension, runtime fixture with a caption
`Fourth sentence carries the player notice. English (auto-generated) Click for settings`),
the translation backend received:

```
'Fourth sentence carries the player notice. English (auto-generated) Click for settings'
```

After (current code, same fixture):

```
'Fourth sentence carries the player notice.'
```

Live YouTube evidence (current code): 10 notice observations were captured in
one run, e.g.

```
raw   "attracted over 3 million views and gained 14,000 new subscribers. English (auto-generated) Click  for settings"
clean "attracted over 3 million views and gained 14,000 new subscribers."
```

No translation, TTS, enqueue or commit event contained notice text.

Stored replay cues (the path behind the user's existing `avReplay3:` history)
were verified with seeded storage in the real extension:

| Seeded cue | HEAD baseline | Current |
|---|---|---|
| `English (auto-generated) Click for settings` | translated as-is | filtered out |
| `attracted over 3 million views. English (auto-generated) Click for settings` | translated with notice | `attracted over 3 million views.` |
| `We changed the settings.` | preserved | preserved |

Robustness gaps closed as well (unit-tested): trailing track label without the
settings hint, and the hint rendered before the label. Genuine speech such as
`I use auto-generated captions in my settings.` and
`English auto-generated captions are hard to read.` is preserved.

### 3. Double-voice guards (code-level; runtime issue NOT reproduced)

Two concrete ways a second voice could start while one is speaking were found
by inspection and closed:

- `tick()` processes segments in array order. A late ready segment inserted
  before the currently playing one could be started by `tick()` /
  `_playSegment()` while the other `<audio>` was still playing. Playback now
  refuses to start when another current-generation segment is `playing`.
- `TimelineScheduler.setVideo()` restored the original volume whenever the
  player element changed. If YouTube replaced the `<video>` element mid-dub,
  the new element played the original at full volume while the dub continued.
  The attenuation is now carried to the new element when a dub is playing.

Both have focused unit tests. They were not observed in the isolated runtime,
so the user-facing double-voice symptom is **UNVERIFIED** as fixed (see below).

## Audio measurements

### Isolated tone loopback (current code)

Recording: `avcapture.monitor`, 51.5 s, 6 dubbed segments; original 440 Hz,
dub 1000 Hz (chosen because 880 Hz is the second harmonic of the original and
would confuse detection).

- Dub bursts (1000 Hz): exactly 6 runs, matching the 6 `audio.started` /
  `audio.completed` trace events. No overlapping dub bursts.
- 440 Hz original: present only 1.67-5.57 s, i.e. until the first dub started.
  It never returned for the rest of the run (continuous ducking by design).
- 440 Hz level during dub frames, relative to its own maximum:
  p50 = 0.002, p90 = 0.003 (about -54 dB / -50 dB). The single boundary frame
  at 0.91 is the analysis window straddling the transition from 440 to 1000.
- No frame with two simultaneous dubbed voices.

Interpretation: in this real browser audio graph, the current code fully
attenuates the original while the dub plays and never overlaps two dubs.

### YouTube runs

- 90 s run (before window fix): 23 segments played, ducking stayed on for the
  whole dubbed period (`video.volume` 0, `_prevVolume` 1), no overlapping
  playback, but one inverted window (finding 1).
- 60 s run (after fixes): 29 segments added, 18 played, 0 overlaps, 0
  `duck(false)` while a segment was playing, 0 inverted windows, 0 notice text
  in the pipeline.
- 10-minute continuous run (600 s, 2239 samples, video time 7.9 s → 607.9 s):
  - video volume was 0 in every sample once dub playback had started;
  - 0 samples with the original audible while a dub was playing;
  - 0 samples with two dubbed segments playing at once;
  - 0 samples with more than one audible media element;
  - final trace window (800 events, seq 2511-3310): 68 segments added, 40
    played/started/completed, 0 failed, 0 inverted windows, 0 duck-off events,
    0 serialization waits.
- 8 s buffered-playback run: the buffered original output (`out.volume`) was 0
  whenever a dub was ready/playing; no sample had the buffered original
  audible during a dub. The buffer closed at 20.5 s when the player changed
  context (ad/navigation), which is expected.

## Changes

- `extension/src/popup/sync_controller.js`
  - clamp inverted `targetEnd` for late segments
  - serialize playback: never start a segment while another current-generation
    segment is playing (`tick()` and `_playSegment()`)
  - carry ducking across player-element swaps in `setVideo()`
  - opt-in bounded trace calls at caption/pipeline/scheduler/audio/duck points
- `extension/src/popup/transcript_controller.js`
  - more robust notice stripping (hint before or after the label, trailing
    label without hint), while preserving real speech
  - trace on rejected captions
- `extension/src/popup/content.js`
  - same UI-label list update, notice-specific trace, dispatch/reject traces
- `extension/src/popup/trace.js` (new)
  - bounded ring buffer, no audio payloads or credentials, console output only
    when `localStorage.AV_TRACE = '1'`
- `extension/src/manifest.json`
  - load `popup/trace.js` first in the content-script list
- `extension/tests/test_replay_sync.js`, `extension/tests/test_transcript_controller.js`
  - tests for the window clamp, overlap guard, element-swap duck carry, and
    notice variants

Note: the earlier uncommitted work in the tree (Piper edge-silence trimming,
pause-aware ASR windows, `base.en`, `originalVolume` UI, cue cleaning, buffer
ducking, tests) was preserved and not reverted.

## Test results

- Full `npm test` in `extension/`: exit code 0, all suites pass (0 failed),
  including REPLAY SYNC 50, TRANSCRIPT CONTROLLER 104, REGRESSION 25+27,
  AUDIO PLAYOUT 39, SARVAM 34, TRANSLATION MODE 55, WORD-LOSS 35.
- Playwright E2E: `extension/tests/e2e/controls.cjs` PASS and
  `extension/tests/e2e/buffer.cjs` PASS (exit 0).
- These unit suites do not by themselves validate the two playback bugs; the
  runtime evidence above is what does.

## Chrome verification steps

1. Open `chrome://extensions`, enable Developer mode, press Reload on
   AakashVani. A stale copy of the unpacked extension keeps the old code until
   reloaded, which alone can reproduce old double-voice behavior.
2. Open the popup: "Original audio" must be 0% for a pure dub. Any value above
   0 intentionally mixes that percentage of English under the dub.
3. Play a YouTube video with English auto-generated captions.
4. Expected: no English under the Telugu voice, no `English (auto-generated)`
   or `Click for settings` spoken, one dub at a time.
5. To inspect diagnostics: in the page console run
   `localStorage.AV_TRACE = '1'`, reload, and watch `[AVTRACE]` lines.

## Round 2 — "not purely perfect" hunt (2026-12-24)

After the two reported bugs were fixed, a systematic imperfections hunt was run
with the same real-runtime method. Four further root causes were confirmed by
measurement and fixed one at a time, each verified in a fresh runtime run.

### 4. Dub lateness grew without bound in direct mode (fixed)

Before: over a 120 s YouTube run, source lateness (`deltaMs`) grew 11 s → 53 s,
29/56 segments were rescheduled, and the queue backlog grew every second.
Root cause (measured): total dub audio was 189 s for ~110 s of source speech
(ratio 1.72). Contributors: Piper Telugu speech at ~0.62 s/word vs English
~0.3 s/word, 0.13-0.62 s of leading/trailing silence per fragment, fragments
of median 6 words (only 18/57 ended a sentence), and a fixed 1.12x playback cap.

Fixes, in order, each measured:
- Backend Piper: trim edge silences (keep 60 ms pad) and fit synthesis pace to
  the target slot. Calibration: natural rate ~19 phonemes/s; pace parameter
  up to 1.45 (≈1.3x effective). The extension now passes a target slot for
  DOM/assembled captions too (previously skipped, so no pace fit at all).
  Verified by direct synthesis: lead/trail silence 0.06 s; a 6.4 s natural
  utterance fits a 2.8 s target at 5.1 s (≈1.25x effective).
- UtteranceAssembler: hold for the next fragment (3.4 s from last arrival,
  6 s span / sentence-complete flushes first) instead of flushing ~280 ms
  after the first fragment whenever playback was behind. Ellipsis-terminated
  fragments ("And I want...") are no longer treated as sentence ends.
- Scheduler: adaptive playback-rate tiers by source lateness (1.25x >4 s,
  1.4x >10 s, 1.55x >20 s; buffered remains 1.6x) with minimum-compression
  floors (slot-ratio alone perpetuated 1.12x), chained-segment occupancy
  based on `playedAt + audioDuration/effectiveRate` (removes ~0.3 s gaps),
  and a bounded-lateness resync that drops stale segments >25 s behind only
  when newer ready speech exists.
- Cold start: first segment previously paid ~3.8 s (translate load) + ~5.8 s
  (Piper load). Warm-up now runs on attach and actually loads both models
  with tiny throwaway requests. First-segment translate dropped to ~0.7 s.

After (150 s direct run): 71 caption commits merged into 41 utterances
(452/452 words, none lost or duplicated), total audio ratio 1.31, gaps
total 0.7 s (was 9.9 s), reschedules 4 (was 29).
After (300 s direct run): lateness flat — first-10 median 7314 ms vs
last-10 median 7186 ms, max 8057 ms, 62/62 segments played, 0 resync drops,
0 discarded. The remaining ~7 s in direct mode is pipeline header
(commit + hold + translate + TTS); use buffered mode for lip-tight sync.
After (150 s buffered run): schedule error p50 318 ms, 0 reschedules,
0 discards, 452/452 words.

### 5. VideoBuffer died deterministically at ~20 s (fixed)

Three separate defects, all reproduced in runtime traces:
- The MediaSource decoder wedges at a fixed frame (playhead frozen,
  `readyState` 2, data still appending ahead). The old code failed the whole
  buffer at 8 s of lag. Now a stall is detected (playhead unchanged >1.2 s
  with excess lag) and the output seeks forward 2 s within buffered ranges
  to recreate the decoder; failure only after 6 fruitless seeks or >25 s lag.
  Verified: a stall at outT 135.5 s recovered via seek, buffer survived the
  full 150 s (final delay 7.27 s of the 8 s target).
- `out.play()` could stay pending forever when starting inside the initial
  buffered-range gap ([0,0.2] then [1.14,...]), wedging the `starting` flag.
  Startup now seeks past the tiny first range and retries play on a 1.5 s
  timeout.
- Filling could time out while a cold pipeline was still working. Grace is
  now 20 s while data arrives; "no data at all" still fails fast.

### 6. Scenario verification (all on final code)

- Pause/resume (150 s, pause at 60 s, rewind): no audio while paused,
  0 overlapping dubs, 440/440 words.
- Rewind to 0 and replay same pass: legitimate re-dub, no duplicates.
- PlaybackRate 1.5x: stable lateness ~10.5 s video-time, 0 drops/failures.
- Replay second pass (same profile, persistent cache): 15 recorded timeline
  cues play with schedule-error p50 5 ms, then clean handoff to live captions.
- ASR fallback (captions off, real Whisper backend): 50 ASR segments, 51/52
  played, stable ~8.5-12 s lateness. ASR word errors remain
  ("minimum wage" → "man them and wage" with the multilingual `base` model);
  the model stays env-configurable (`ASR_MODEL=base.en` for English-only use).
- Tone loopback (440 Hz original / 1000 Hz dub, recorded mix): exactly
  6 dub bursts for 6 segments; original ≤0.9% (p90) during dubs.
- Pause/seek/replay/ASR runs show 0 samples with >1 audible media element.

## Changes (round 2 additions)

- `backend/app/services/piper_tts.py`: edge-silence trim; calibrated pace fit
  (19 phonemes/s natural, pace parameter cap 1.45, inverted sub-linear curve).
- `backend/tests/test_piper.py`: leading-silence assertion on real synthesis.
- `extension/src/popup/utterance_assembler.js`: fragment hold/span flush
  policy; ellipsis is not a sentence boundary.
- `extension/src/popup/transcript_controller.js`: phrase boundary ignores
  trailing ellipsis.
- `extension/src/popup/sync_controller.js`: target slot passed for all TTS
  sources; adaptive rate tiers + compression floors; occupancy-correct
  chaining; bounded-lateness resync drop; buffer-delay compensation;
  warm-up on attach; buffer open/close delay bookkeeping.
- `extension/src/popup/video_buffer.js`: stall-seek recovery, play() retry
  timeout + start-range seek, filling grace rework, stronger recovery rates,
  per-failure reason traces.
- `extension/src/popup/service_worker.js`: warm-up loads the actual translate
  and TTS models (local path only); stale `ducking` key replaced.
- Tests: assembler hold/ellipsis (test_podcast.js), adaptive rate + resync +
  occupancy (test_replay_sync.js), recovery-rate tiers (test_podcast.js),
  controls E2E assertion scoped to translate calls (warm-up TTS is legitimate).

## Test results (round 2)

- Backend targeted Piper tests: 26 passed, including real Telugu synthesis
  with the <0.25 s leading-silence assertion.
- Full `npm test` in `extension/`: exit 0, all suites 0 failed
  (REPLAY SYNC 56, TRANSCRIPT CONTROLLER 104, REGRESSION 25+27,
  AUDIO PLAYOUT 39, SARVAM 34, TRANSLATION MODE 55, WORD-LOSS 35).
- Playwright E2E: `controls.cjs` PASS, `buffer.cjs` PASS.

## Round 3 — word rejection, mid-pauses, English words (2026-12-24)

Reported symptoms: some words rejected, ~1 s pauses mid-stream, English words
(GenZ, Instagram, ...) mishandled. Each was reproduced and measured.

### 7. Words silently eaten by prefix stripping (fixed)

A gauntlet fixture (10 known caption lines through the real pipeline) lost the
first word of `GenZ slang: ...` because "GenZ" was also the first committed
word ever: `_wordPrefixLen` returned 1 and `reconcile()` stripped it as a
"prefix overlap", bypassing the existing ≥2-word anchor guard. Fix: a 1-word
forward-prefix strip is honoured only for same-cue growth / seeded state; for
a genuinely later timed cue it requires ≥2 words. The pending-overlap site
keeps a 1-word strip only when it re-shows the entire pending text
(same-passage growth). Regression tests added; gauntlet now 108/108 words,
YouTube run 453/453, word-loss suite 35/35.

### 8. Mid-stream ~1 s pauses (fixed)

Trace analysis of a 150 s YouTube run showed exactly two gaps >1 s: the next
long utterance finished synthesizing ~1.1 s after the previous fragment ended,
plus a fixed 500 ms ready-lead. Fixes: ready-lead collapses to 80 ms when the
caption is already stale, and the assembler span-flush threshold drops
6 s → 4.5 s so generation starts earlier. After: 0 gaps >600 ms in 150 s
(max 481 ms), lateness p50 improved 8.3 s → 6.7 s.

### 9. English words like GenZ / Instagram (improved; one UNVERIFIED path)

- Local translation transliterates them correctly (verified: GenZ → జెన్ జెడ్,
  Instagram → ఇన్స్టాగ్రామ్, ChatGPT → చాట్ జిపిటి) and they survive the
  extension pipeline (gauntlet evidence above).
- When Latin script survives translation (Chrome/Sarvam paths), Piper
  phonemizes it, but brands were mangled as single tokens ("GenZ" →
  "Jenz-ed"). The backend sanitizer now splits camelCase/acronym/digit
  boundaries (GenZ → "Gen Z", ChatGPT → "Chat GPT", iPhone15 → "i Phone 15"),
  so espeak pronounces them as words/letters. Unit-tested.
- UNVERIFIED: Chrome Translator en→te output for these words could not be
  captured here (the language pack never downloads in the isolated browser:
  availability stays "downloadable" with no progress).
- Known MT limitation (not fixable in this layer): IndicTrans2 normalizes
  immediate repeats — "no no no" → two, "fr fr" → one, "very very" → one
  intensifier. The extension/backend preserve whatever the translator emits.

### 10. Screenshot noise: `/health` 404s and repeated prepare calls

- `GET /health` 404: no extension code calls that path (popup/SW use
  `/api/v1/health`); likely an external health-check. A `/health` alias was
  added to the backend anyway (verified 200).
- Repeated `POST /tts/piper/prepare`: warm-up/attach/503 paths each started a
  competing prepare+poll loop. `prepareCheckpoint` is now single-flight per
  language+backend in the service worker.

## Changes (round 3 additions)

- `extension/src/popup/transcript_controller.js`: `_prefixStripLen` guard for
  later timed cues; pending-overlap 1-word strip only on full re-show.
- `extension/src/popup/sync_controller.js`: adaptive ready-lead (80 ms when
  the caption is already stale).
- `extension/src/popup/utterance_assembler.js`: span flush 6 s → 4.5 s.
- `extension/src/popup/service_worker.js`: single-flight prepare.
- `backend/app/services/piper_tts.py`: camelCase/acronym/digit splitting in
  `_sanitize_text`.
- `backend/app/main.py`: `/health` alias.
- Tests: GenZ regression (test_transcript_controller.js), brand splitting
  (test_piper.py), ready-lead expectation (test_caption_pipeline.js).

## Test results (round 3)

- Full `npm test`: exit 0 (all suites 0 failed, incl. TRANSCRIPT 105,
  WORD-LOSS 35, CAPTION PIPELINE 66).
- Backend targeted Piper tests pass (incl. brand splitting, trim).
- Playwright E2E: controls PASS, buffer PASS.
- Runtime: gauntlet fixture 108/108 words; YouTube 150 s with 0 gaps >600 ms,
  453/453 words, 0 multi-playing samples.

## Limitations / UNVERIFIED

- **UNVERIFIED:** the exact double-voice report in the user's live session was
  not reproduced with the current on-disk code. Isolated runtime measurements
  show correct ducking and no dub overlap. If the user's Chrome still runs a
  stale extension build, reloading is required before re-testing. If the
  symptom persists after reload with "Original audio" at 0%, that is a new
  datapoint (which video, buffer setting, ad/pause state) that this run could
  not capture.
- The tone fixture is a local page, not YouTube; it verifies the browser audio
  graph and ducking logic, not YouTube-specific player quirks.
- The 880/1000 Hz dub is synthetic; prosody and TTS loudness differ from real
  Piper output.
- ASR fallback, speaker matching and Sarvam cloud paths were not exercised.
- Chrome Translator availability was not forced; local translation handled the
  translation path.
- The buffered run was short and was interrupted by a player context change.

Round-2 addendum to the limitations above: ASR fallback was exercised
(captions off, real backend) and works end-to-end (see finding 6), but its
word accuracy is bounded by the configured Whisper model (`base` by default;
set `ASR_MODEL=base.en` on the backend for English-only speech). Speaker
matching (podcast mode) and the Sarvam cloud path remain UNVERIFIED in this
round. Direct (non-buffered) playback carries a stable ~7 s pipeline header;
buffered mode is the lip-sync path (p50 error ~0.3 s). The backend on port
8000 must be restarted and the extension reloaded for the round-2 backend
and extension changes to take effect.
