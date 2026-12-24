# Cue-Clock Dubbing — Implementation Plan

Date: 2026-12-13
Status: PLAN (not implemented). Requires user approval before execution.

**Goal.** A dub that is *synchronized with the speaker's voice* — on first watch as close as
physics allows, and on replay of the same video exact (±100 ms), including backward and forward seeking.

**Non-goals.** Voice cloning/timbre matching; real-time dubbing of content with no captions and no
audio access beyond playback; any scraping/attestation circumvention of YouTube endpoints.

---

## 0. What "exact match" can and cannot mean (verified, not assumed)

Verified on this machine against `youtube.com/watch?v=iG9CE55wbtY` (TED talk, ~20 min, captioned)
and against the fixture video. Facts:

| Probe | Result |
|---|---|
| `v.textTracks` on the live page | **empty** — YouTube never exposes its cues to the page |
| `.ytp-caption-segment` in DOM | **works** — captions render at play time (~at utterance start) |
| `GET timedtext?...&fmt=json3` (curl) | HTTP 200, **0-byte body** (PO-token/bot wall). Not usable. |
| Same fetch from the watch page (fetch in page context) | HTTP 200, **empty body** |
| `get_transcript` innertube with `contentCheckOk`/`racyCheckOk` | HTTP 400 `Precondition check failed` |
| Audio URL in `ytInitialPlayerResponse` | `signatureCipher`-wrapped; fetch resolves but PO-token gates content |
| Measured dub lateness today (fixture) | 1.4 s → 2.3 s → 3.4 s → 3.9 s across cues (first watch, warm backend) |
| Caption→committed→TTS→play pipeline floor | MT ≈ 1.4 s + TTS ≈ 0.8 s + stability gate ≈ 0.3–2 s ⇒ **~2–2.5 s floor for reactive dub** |

Consequences:

1. **YouTube does not hand out a full transcript + timeline at page load.** Any design that
   starts by downloading "the full caption file" is dead on arrival — verified three times.
2. Even with a perfect pipeline, first-watch dub trails speech by the MT+TTS latency
   (~1.5–2 s after optimizations). This is information-theoretic: you cannot speak a translation
   of words that have not been said yet. Simultaneous-interpretation lag is a feature, not a bug.
3. **Exact sync is achievable in exactly two situations:**
   a. **Replayed video** — the timeline + synthesized segments can be cached on first watch and
      re-scheduled sample-accurately on subsequent plays (most watch sessions are replays of
      popular videos — this covers the majority of real usage).
   b. **Local/sidecar media** (the test fixture, a user's own video file with a `.vtt`) where the
      full cue timeline exists before playback — then even the first watch is exact.

**So the plan delivers "exact sync" as (a) automatic for repeats and (b) available for local
media, and drives first-watch lag down to the MT+TTS floor (~1.5–2 s). That is the honest maximum.**
Anything claiming first-watch exact sync on YouTube is speculation; none of it survived probing.

---

## 1. Target architecture ("Cue-Clock")

Two cooperating subsystems; both reuse existing pieces where proven.

```
                ┌──────────────────────┐
   DOM cue ───► │ CueTimelineRecorder  │  (NEW) — append-only, keyed by (videoId, trackHash)
   capture      │ (content script)     │
                └─────────┬─────────────┘
                          ▼  tStart(video-time), duration, text, synthCacheKey
                ┌──────────────────────┐
                │ CueClockScheduler    │  (NEW) — Web Audio, sample-accurate, re-anchored on seek
                │ replaces <audio>     │
                └─────────┬─────────────┘
                          ▼  play(cue) at cueStart (replay/prepared) or ASAP (live)
   existing pipeline      TimelineScheduler        Ducking gains per cue
   (translate→TTS) ──────► TimelineScheduler ────► destination
```

### 1.1 Cue timeline record
Per video: `{ videoId, videoDuration, trackSignature, cues: [{id, start, end, text, synthKey, status}] }`.
- Built live from DOM observations (times = `video.currentTime` at first sight — same values we already use).
- `trackSignature` = hash of first N cues; guards against YouTubers editing captions or
  different videos sharing an ID across regions.
- Persisted in IndexedDB (`aakashvani_timeline_v1_<videoId>`), capped (30 videos / 30k cues),
  LRU-evicted, alongside existing `PersistentCache` infra.

### 1.2 CueClockScheduler
- One `AudioContext`, one master `GainNode` (ducking), one `AudioBufferSourceNode` per cue.
- `video.currentTime` is the **only** clock of truth. Audio clock mapped via
  `delta = video.currentTime - ctx.currentTime` once at schedule time; re-anchored on every
  `seeked`/`ratechange`/`play`/`pause`.
- `seek` ⇒ cancel all pending cue sources (generation counter, same pattern as today),
  re-anchor, resume from cue list — **no pipeline flush, no re-translation, no re-synthesis**
  when audio is cached. This is what makes backward seeking *exact*.
- Overlap policy: short crossfade (20 ms gain ramps), never two full sentences at once.
- Late cue on a replay: drop cue if `video.currentTime > cue.start + slack` (slack = 1.0 s),
  never catch up by chipmunking.

### 1.3 Replay path (the payoff)
On `play` for a known videoId with a complete timeline: pre-load all cached segments
(by `synthKey = hash(text|lang|backend)` — the existing TTS cache key, unchanged),
schedule them at `cue.start`, and leave the reactive pipeline as backfill for missing cues only.
Seeking is exact anywhere; `playbackRate` is applied by re-anchored scheduling (no chipmunk).

### 1.4 First-watch path (improved "Live" path)
- Keep caption observation; commit text on **first stability edge** (unchanged) and immediately
  enqueue translation with the existing `LOOKAHEAD=3`.
- Replace `<audio>` playout with the same CueClockScheduler in "ASAP" mode: schedule at
  `max(video.currentTime + READY_LEAD, cue.start)` — same rule, better clock, clean teardown on seek.
- Add **adaptive catch-up** (already landed): `playbackRate` up to 1.3× pitch-preserved when behind.

### 1.5 Prepared dub (explicit user action, exact even first time)
For local files (`<track>` present — the E2E fixture proves this works) and for any YouTube
video whose captions are reachable, add a popup button **"Prepare dub (offline)"** that:
1. Resolves the cue list (DOM never has it — instead: play-through capture OR local file track;
   for YouTube this means one real-time play-through while we synthesize everything — honest UX:
   "preparing requires one play-through; after this, every replay is perfectly synced");
2. Synthesizes all cues through the normal pipeline (transcript cache hits make repeat runs cheap);
3. Marks the video "prepared" — thereafter it behaves like a prepared replay forever.

### 1.6 Backward stability — what changes for `MAX_RESCHEDULE_DELAY`/`LATE_AUDIO_THRESHOLD`
These become irrelevant in replay mode (audio is pre-timed). In Live mode they stay as today.
No semantics removed; both schedulers coexist behind a `syncEngine: 'cueClock' | 'legacy'` setting
(default `cueClock`, auto-fallback to `legacy` on any Web Audio failure).

---

## 2. Phases & tasks

**Phase 0 — Telemetry first (½ day)**
- Add `segmentStartVsVideoMs` to the existing scheduler metrics (already have `latenessMs` vs original start — reuse).
- E2E asserts improvement numbers; nothing ships blind.

**Phase 1 — CueTimelineRecorder + persistence (1–2 days)**
- `transcript_controller` (or new module) emits `cueObserved(t, text)`; content.js supplies video time for DOM cues (already has it) and true cues for `<track>` mode.
- IndexedDB store + LRU (reuse `persistent_cache.js` patterns); capacity guard; videoId from `ytInitialPlayerResponse`/`location`/fixture page.
- Unit tests: record → reload → identical timeline; quota eviction; corrupt-entry recovery.

**Phase 2 — CueClock Web Audio scheduler (2–3 days)**
- New `cue_scheduler.js`: AudioContext, per-cue GainNode, anchor/re-anchor math, seek/cancel via generation counter, pause/resume, rate changes.
- Replaces `<audio>` usage in `TimelineScheduler` behind `syncEngine` flag; `<audio>` path kept as fallback (delete in a later PR after soak).
- Ducking: one master gain (ducks original video? No — ducking *video* stays via `video.volume`, unchanged, but with ramp, plus optional gain on dub bus for balance).
- E2E: fixture test — dub starts within 250 ms of each cue for all 5 cues, seek to 5 s resumes within 150 ms, rate 2.0x stays in sync.

**Phase 3 — Replay sync (1 day)**
- Wire `play`/`seeked`/`ratechange` → `cueClock.reanchor()`; cancel on `pause`/`emptied`.
- LRU preload of next 60 s of cue audio on `timeupdate`.
- Manual verification script: play → seek ±10 s repeatedly → dub follows exactly (metrics: per-seek resume < 300 ms, 100 % of cues after seek still fire).

**Phase 4 — Prepared dub for local media (1–2 days)**
- Detect `<track kind="captions">` (fixture has one) → full cue list immediately.
- Popup button "Prepare dub for this video" → batch pipeline (respect backend concurrency: local MT is serialized by `_lock` anyway), progress bar, "Ready ✓" state.
- After prepare, playback is exact from the first second.

**Phase 5 — Hardening & rollout (1 day)**
- Feature-flag `syncEngine`; default `cueClock`; auto-fallback to legacy on exception; keep both paths tested.
- Backend: keep as-is (works), plus optional `piper_workers` bump documented (CPU permitting).
- Soak: 30-min playback fixture + seek storm + language switch mid-file; confirm no leaks (nodes disconnected, sources stopped, IDB size bounded).

**Verification gates (all must pass before merge):**
1. `npm test` green, plus new tests: timeline persistence, seek re-anchor, rate-change re-anchor, replay-vs-first-watch lateness (assert replay |Δ| < 100 ms vs cue table).
2. `npm run test:e2e` green; extended with "seek to 7.0 s → next dub starts within 250 ms of cue at 8 s".
3. Manual: TED talk 5-minute sample both first-watch and replay; report measured lateness histogram (print from metrics) before/after.

---

## 3. Self-review of this plan (findings, fixed)

1. **First draft proposed fetching `timedtext` directly** — disproven twice (empty 200 + page-context empty body; PO-token). Removed. Plan now never relies on YouTube internals; all cues come from observation.
2. **First draft promised "exact sync on first watch"** — impossible (see §0). Promise narrowed to: exact on replay/prepared; ~1.5–2 s floor first watch, and quantified, not vowed.
3. **Seek handling originally reused existing `flush()`** — that re-translates; changed to re-anchor-only with cached segments; `flush` stays for language switch/seek only in Legacy mode.
4. **`<audio>` kept** → replaced by Web Audio: zero-latency starts, precise ramps, no element churn; old path kept as fallback, not default.
5. **Web Audio autoplay policy** — AudioContext must resume on user gesture; play button covers it; add explicit `resume()` on first `play` event. Noted in Phase 2.
6. **Drift over long videos**: scheduling each cue independently off `video.currentTime` (not accumulated ctx time) so no cumulative drift; seek re-anchor snaps everything.
7. **Cache stampede on seek-storm**: schedule only cues in [now−2s, now+120s]; eviction by LRU; a seek outside window lazily loads.
8. **Caption edits by channel (rare)**: trackSignature mismatch → timeline discarded, fall back to Live mode for that video; never plays stale text for a changed track.
9. **Dual audio paths confusion**: only one engine may own `video.volume` at a time; meter with a single `DuckManager`; legacy flag arbitrates.
10. **What about original YouTube audio?** Ducked, never removed (user hears both: dub + quiet original — this is the desired "same room" experience; a "mute original" toggle already exists via ducking slider).
11. **Fallback when Web Audio unavailable (old Chromium)**: legacy path unchanged; user sees no regression.
12. **What about music/no-caption videos?** No cues ⇒ no dub (unchanged behavior). Not a regression; noted.
```

---

## 4. Honest limitations (repeat at top of every status update)

- First watch of a never-seen YouTube video: dub will trail ~1.5–2 s. No browser extension can beat the speak-then-translate bound without pre-downloaded media.
- YouTube gives no caption timeline except by watching; treat YouTube captions as an oracle that opens 1.5 s after each utterance starts.
- "Match the speaker" for timbre/identity is out of scope (would need voice cloning per speaker — separate ethics/legal review).
- Live streams: same bound as first-watch, forever.

---

## 5. Second-pass review (2026-12-13, after re-reading every relevant module)

Re-checked the plan against the real code (`content.js` capture path, `sync_controller.js` scheduler,
`persistent_cache.js`, `manifest.json`, E2E fixture). Findings and corrections, in order of severity:

1. **`ytInitialPlayerResponse` is not reachable from a content script** (isolated world). Video ID must come from `location`/`link[rel=canonical]`; local files get a synthetic id from the caption-track URL hash. → Fixed in §1.1; the IndexedDB store key is `(origin|pathname|?v=, trackSignature)`, not raw videoId from the player object.
2. **Storage quota unaddressed.** A 20-min dub ≈ 400 cues × ~110 KB ≈ 45 MB — fine, but `storage.local` default quota is far smaller than that. → Phase 1 must either add MV3 `"unlimitedStorage"` (no prompt) or cap the timeline cache LRU (keep 10 videos / 25 MB) + rely on existing TTS LRU for audio bytes. Decision recorded: add `unlimitedStorage` + LRU cap of 8 videos × 40 MB.
3. **"±100 ms" claim was too strong.** Web Audio clock is sub-millisecond, but cue times recorded via DOM observation carry ±100–300 ms jitter (captions can render before/after the audio they describe). → Acceptance criterion restated: replay sync within **one caption cadence of ±250 ms**, measured per cue, vs. today's multi-second drift. First-watch lag stated honestly as ~1.5–2 s median (MT+TTS bound), not "near-zero".
4. **Pause handling under-specified.** If the AudioContext keeps running while the video is paused, the dub runs ahead. → Phase 2 must `ctx.suspend()` on `pause`/`emptied` and `ctx.resume()` on `play` with a video-clock re-anchor on every transition. Added as an explicit test (pause mid-cue → no audio runs ahead).
5. **Seek with partially-cached timeline** — unstated: seek lands before cues never synthesized → those cues fall back to the Live path independently; already-cached cues still fire exactly on time. → Stated in §1.3; a test will cover mixed cache state (cue 1 cached, cue 3 missing).
6. **`playbackRate` change mid-flight** — in-flight <1 s of audio must be cut or it desyncs. → Explicit: on `ratechange`, re-anchor and hard-stop sources that would violate the new timeline; new cues schedule from the new rate.
7. **Local-file captions are the only "zero-lag first watch" case** (fixture already proves it: full `.vtt` up front). Phase 4 reworded: the "Prepare dub" button does full synthesis only for local/fixture media; for YouTube the button becomes "Prepare by watching once" — the first pass builds the timeline + cache, the second pass (and any later seek) is exact. No false promises in UI copy.
8. **Cue identity**: `id = hash(videoFingerprint | ordinal | text)`; duplicates ("Yeah." twice) are distinct cues. (Plan previously implied text-hash sufficed.)
9. **Ordering under seek storm**: canceling by generation must also silence already-started sources (keep `source.stop()` list per generation, not just future scheduling). Added to Phase 2 checklist.
10. **No new uplift from server changes**: backend stays untouched; Piper stays single-threaded (it keeps the process stable; MT is the serialized stage and is already in a thread). Noted so nobody "optimizes" the backend mid-plan.
11. **CSP**: no remote code fetches anywhere in the design; consistent with MV3 CSP. timedtext/`get_transcript` probes are **dropped from the design** — they were exploratory and are also ToS-dubious. Keep only DOM capture.
12. **What is definitively NOT achievable** (unchanged): first-watch exact sync; live-stream sync tighter than MT+TTS latency; word-for-word lip movement. Anyone promising these is overselling.
13. **Success metric** is now explicit: fixture video — every cue's scheduled start within 250 ms of its `.vtt` timestamp on replay; seek-to-50 % resumes < 500 ms; unit suite stays green; zero cue drops on seek storm ×20; TTFB of first dub syllable unchanged (< 2.5 s).

Open items for the user to decide before Phase 1:
- (a) OK to add `unlimitedStorage` permission (no prompt shown; used for the timeline+audio cache)?
- (b) Is YouTube replay-sync (build timeline on first play, perfect afterward) acceptable as the sync story, or do you require first-watch sync on YouTube too (possible only with slower-than-playback pre-processing = extra first-watch delay, or local-file playback)?
