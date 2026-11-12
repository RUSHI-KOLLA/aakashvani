Repo commit: dfd16c8
Date: 2026-11-12
Files read: 49
Directories not read: .git/, node_modules/, scripts/, backend/venv/, backend/checkpoints/, backend/third_party/, backend/app/__pycache__/, backend/app/routers/__pycache__/, backend/app/services/__pycache__/
Git history available: yes

Method note (not report prose): every statement below is grounded in a static read of a
repository file at `path:LINE`, or in the output of running an existing Node test file, or
in `git log`. Where a citation is written as `:NNN` it continues the `path/file.ext` named
immediately before it inside the same parenthesis or table row. Anything not directly citable is marked `[INFERRED]` with one line of
reasoning. No browser was launched, no network was used, no dependency was installed,
no source file was modified. Backend Python tests were counted from source but **not
executed** (only existing Node test files were run). Full reads were done for the core
files; `docs/`, `extension/tests/`, `backend/tests/`, `PROJECT_STATE.md` and
`IMPLEMENTATION_REPORT.md` were read partially (targeted sections/line ranges).

---

## A. §1.4 Requirements

### A.1 Functional requirements (9)

- **FR1 — Capture source captions from the playing video.** Read YouTube `TextTrack`
  cues first and fall back to DOM caption nodes only when no TextTrack cues exist
  (`extension/src/popup/content.js:176-180`, reader functions
  `extension/src/popup/content.js:136` and `:155`).
- **FR2 — Preserve source timing.** Each captured caption carries `startTime`/`endTime`
  for TextTrack cues (`extension/src/popup/content.js:98-117`); DOM captions are stamped
  with the video's `currentTime` at capture time rather than faking `0→0`
  (`extension/src/popup/content.js:119-136`, invariant stated at `:119-124`).
- **FR3 — Revision-aware reconciliation.** A newly observed caption is reconciled against
  an append-only committed prefix plus an editable pending region; committed text can
  never be rewritten by a later observation (`extension/src/popup/transcript_controller.js:300-311`).
- **FR4 — Stability-gated commitment.** Pending text is committed only after it survives
  unchanged for `MIN_STABILITY_MS=300` with `MIN_OBSERVATIONS=2`, or at
  `MAX_STABILITY_MS=2000` (forced release) (`extension/src/popup/transcript_controller.js:22-25`,
  decision point `extension/src/popup/transcript_controller.js:523-559`).
- **FR5 — Translate and synthesize each committed phrase.** `processLine()` resolves a
  translation (cache key `text|lang|mode`, `extension/src/popup/sync_controller.js:1407`)
  then audio (cache key `text|lang|backend`, `extension/src/popup/sync_controller.js:1464`)
  through the service worker (`extension/src/popup/service_worker.js:392-549` message router).
- **FR6 — Align target-language speech to the source timeline.** Segment scheduling uses
  `targetStart = max(now + 0.5s, caption.startTime − 0.3s)`
  (`extension/src/popup/sync_controller.js:280-301`, constants at `:378` and `:286`), and
  playback is driven by a 100 ms tick (`extension/src/popup/sync_controller.js:154-157`).
- **FR7 — Survive non-monotonic viewer actions.**
  Seek ≥0.5 s → caption-state reset + `flush(preserveCache)`
  (`extension/src/popup/content.js:614-632`); pause/resume → `pauseDubbed`/`resumeDubbed`
  (`extension/src/popup/content.js:633-634`); playback-rate change → `handleRateChange`
  (`extension/src/popup/content.js:635`, `extension/src/popup/sync_controller.js:654-665`).
- **FR8 — Bounded recovery for short rewinds.** A backward seek ≤30 s preserves cached
  segments (`extension/src/popup/content.js:629-630`); `invalidateStaleGenerations`
  discards only segments beyond `cacheWindowS` (default 30 s) or still processing
  (`extension/src/popup/sync_controller.js:102-135`, default `extension/src/popup/sync_controller.js:22`).
- **FR9 — Zero contamination from superseded positions.** A generation counter is
  incremented on flush/seek (`extension/src/popup/sync_controller.js:1698-1701`) and
  `tick()` discards any segment whose generation is older than current
  (`extension/src/popup/sync_controller.js:414-430`); in-flight pipeline results are
  dropped when the generation moved on (`extension/src/popup/sync_controller.js:1211-1216`).

Additional functional capability (not part of the fixed problem statement, present in code):
optional ASR fallback for caption-less video, user opt-in only
(`extension/src/popup/sync_controller.js:1122-1140`, toggle read at
`extension/src/popup/sync_controller.js:958-963`).

### A.2 Non-functional requirements (6)

- **NFR1 — Bounded memory over long sessions.** Translation/TTS maps capped at 20 entries
  (`extension/src/popup/sync_controller.js:756`), segment log capped at 500 entries
  (`extension/src/popup/sync_controller.js:28`), 30 s periodic cleanup timer
  (`extension/src/popup/sync_controller.js:701`, `:1736-1755`).
- **NFR2 — Bounded per-observation work.** Word diff is an LCS bounded by
  `MAX_DIFF_LEN = 300` (`extension/src/popup/transcript_controller.js:49-55`).
- **NFR3 — Bounded queues and backpressure.** Caption queue capped at 8 with oldest-drop
  (`extension/src/popup/sync_controller.js:1038-1044`), pipeline concurrency capped by
  `LOOKAHEAD = 3` (`extension/src/popup/sync_controller.js:692`, `:1206`), checkpoint
  retry buffer capped at 10 (`extension/src/popup/sync_controller.js:698`).
- **NFR4 — Local-first / privacy.** Service-worker header states TTS is local Piper ONNX
  and the worker "never touches Translator API directly"
  (`extension/src/popup/service_worker.js:1-5`); README lists local Piper as privacy-first
  (`README.md:16`).
- **NFR5 — Degraded-mode safety.** IndexedDB failure falls back to in-memory only with a
  warning (`extension/src/popup/persistent_cache.js:21`), store-missing recovery
  (`extension/src/popup/persistent_cache.js:70`), and per-op memory fallback on get/set
  (`extension/src/popup/persistent_cache.js:100-114`).
- **NFR6 — Observability without unbounded growth.** Structured per-segment lifecycle log
  (`extension/src/popup/sync_controller.js:58-69`) plus metrics counters
  (`extension/src/popup/sync_controller.js:30-39`) and a session collector capped at 1000
  samples (`extension/src/popup/metrics_collector.js:15`).

---

## B. §2.1 Design overview

### B.1 Narrative (6 sentences)

AakashVani is a Chrome MV3 content script pair plus a FastAPI backend: `content.js`
captures captions from the YouTube page (`extension/src/popup/content.js:136-180`) and
routes every stable observation into `SyncController.ingestCaption`
(`extension/src/popup/content.js:381-383`, `extension/src/popup/sync_controller.js:1074-1097`).
`TranscriptController` owns all text reconciliation — append-only committed prefix,
pending region, stability timers and phrase segmentation — and returns committed segment
objects (`extension/src/popup/transcript_controller.js:312-464`).
`SyncController` is the pipeline orchestrator: it queues segments (bounded at 8),
prefetches up to `LOOKAHEAD = 3` concurrent translation+TTS jobs, and caches results in
LRU memory maps mirrored to IndexedDB (`extension/src/popup/sync_controller.js:1038-1044`,
`:1205-1250`, `:1407`, `:1464`).
`TimelineScheduler` is a separate, video-clock-driven playback engine that stores
segments sorted by `targetStart`, plays them 300 ms early to compensate pipeline latency,
and discards stale generations or segments later than 8 s
(`extension/src/popup/sync_controller.js:165-278`, `:378-393`, `:400-470`).
Chrome messaging moves translation and TTS work to the service worker, which calls either
the Chrome Translator API through an offscreen document or the local/ccloud backend
(`extension/src/popup/service_worker.js:1-5`, `:104`, `:128`).
The design separates *text truth* (append-only, monotonic, owned by TranscriptController)
from *time truth* (the video element's `currentTime`, owned by TimelineScheduler), which
is what allows seek/skip/repeat/speed changes to be handled without rewriting already
committed speech (`extension/src/popup/transcript_controller.js:300-311`,
`extension/src/popup/sync_controller.js:400-407`).

### B.2 Boundary shapes (interfaces between components)

| Boundary | Direction | Shape | Citation |
|---|---|---|---|
| Caption → pipeline | content → SyncController | `ingestCaption(caption)` where `caption = {id, text, startTime, endTime, duration, source, untimed, capturedAt}` | `extension/src/popup/content.js:98-117`, `extension/src/popup/sync_controller.js:1074` |
| Pipeline → reconcile | SyncController → TranscriptController | `reconcile(caption)` returns `segment[]` or `null` | `extension/src/popup/transcript_controller.js:312`, `extension/src/popup/sync_controller.js:1090-1096` |
| Segment object (text side) | TranscriptController → SyncController | `{id, text, startTime, endTime, seq, state, timings}` — `seq` gates lifecycle marks | `extension/src/popup/transcript_controller.js:562-624`, lifecycle guards `extension/src/popup/sync_controller.js:1457-1460` |
| Segment object (time side) | SyncController → TimelineScheduler | `{id, caption, targetStart, targetEnd, generation, sequenceNumber, state, audio}` | `extension/src/popup/sync_controller.js:13-24`, `:280-301` |
| Work request | content/SyncController → service worker | `{type:'TRANSLATE'|'TTS_ONLY'|'TTS_STREAM'|'ASR_*', text, language, mode/backend, apiKey}` | `extension/src/popup/sync_controller.js:1410-1417`, router `extension/src/popup/service_worker.js:392-549` |
| Settings | `chrome.storage.local` → both contexts | keys `ducking, mode, language, apiKey, ttsBackend, asrFallback, cacheWindowS, latePolicy, maxCacheEntries, persistentCache` | `extension/src/popup/sync_controller.js:765-772`, change handler `:904-988` |
| Lifecycle callbacks | Scheduler → TranscriptController | `onSegmentCompleted/onSegmentPlaying/onSegmentMissed/onStaleDrop` hooks | `extension/src/popup/sync_controller.js:41-53` |
| Backend HTTP | service worker → FastAPI | `POST /api/v1/translate`, `/api/v1/tts`, `/api/v1/tts/piper`, `/api/v1/asr`, `GET /api/v1/health` | `backend/app/main.py:55-58` (router registration) and `:90` (health), `backend/app/routers/translate.py:23`, `backend/app/routers/tts.py:35` (response shape `:63-70`), `backend/app/routers/piper.py:36` (response shape `:95-101`), `backend/app/routers/asr.py:70-105` |

### B.3 Data stores

| Store | Owner | Contents | Bound | Citation |
|---|---|---|---|---|
| In-memory LRU `Map`s | SyncController | `_translationCache`, `_ttsCache` (base64 audio ~100 KB/entry) | `_cacheMax = 20` | `extension/src/popup/sync_controller.js:754-756` |
| IndexedDB `AakashVaniCache` v3 | `PersistentCache` | stores `cache_translation`, `cache_tts`, index `timestamp` | LRU count + evict oldest | `extension/src/popup/persistent_cache.js:30-45`, `:126-129` |
| Memory fallback inside `PersistentCache` | `PersistentCache` | mirror of hot keys when IDB unavailable | `maxEntries` | `extension/src/popup/persistent_cache.js:109-114` |
| `chrome.storage.local` | extension settings | mode/language/apiKey/ducking/cacheWindowS/latePolicy/maxCacheEntries/persistentCache | n/a (small scalars) | `extension/src/popup/sync_controller.js:765-772` |
| Scheduler segment array | TimelineScheduler | pending/ready/playing segments sorted by `targetStart` | plus `segmentLog` capped 500 | `extension/src/popup/sync_controller.js:15-28` |
| TranscriptController state | TranscriptController | `committedPrefix`, `committedWords`, `uncommitted`, `segments` (max 50), repeat-signature map | `maxSegments=50`, `MAX_RECENT_IDS=200` | `extension/src/popup/transcript_controller.js:194-207`, `:34-35` |
| Metrics arrays | MetricsCollector | slot-error / recovery / preservation samples | `MAX_SAMPLES = 1000` | `extension/src/popup/metrics_collector.js:15-23` |
| Piper checkpoints on disk | backend | `backend/checkpoints/piper_voices/piper_{te,hi,ml,mr}/` | per-language | `backend/app/services/piper_models.py:43-48` |

---

## C. §2.2 Diagrams

### C.1 Context / data-flow diagram

```mermaid
flowchart LR
  YT["YouTube page (video + TextTrack/DOM captions)"]
  CS["content.js (content script: capture, dedupe, seek/pause/rate listeners)"]
  TC["TranscriptController (reconcile, stability, phrase split)"]
  SC["SyncController (queue, prefetch, translate+TTS pipeline)"]
  TS["TimelineScheduler (targetStart ordering, tick, generation filter)"]
  AUD["HTMLAudioElement per segment (300ms audio lead)"]
  SW["service_worker.js (message router, timeouts)"]
  OFF["offscreen.js (Chrome Translator API host, tab audio capture)"]
  BE["FastAPI backend (Piper TTS / Sarvam / faster-whisper ASR)"]
  IDB[("IndexedDB AakashVaniCache")]
  ST[("chrome.storage.local")]

  YT --> CS --> TC --> SC --> TS --> AUD
  SC <--> SW
  SW --> OFF
  SW <--> BE
  SC <--> IDB
  SC <--> ST
```

Citations: `extension/src/popup/content.js:136-180`, `extension/src/popup/transcript_controller.js:312`,
`extension/src/popup/sync_controller.js:1074`, `extension/src/popup/sync_controller.js:1205`,
`extension/src/popup/sync_controller.js:400`, `extension/src/popup/service_worker.js:392`,
`extension/src/offscreen.js:312`, `backend/app/routers/piper.py:95`, `extension/src/popup/persistent_cache.js:30`.

### C.2 Component / class diagram

```mermaid
classDiagram
  class contentScript {
    +readCaption() caption[]
    +dispatchState(state, reason)
    +seekedHandler()
    +rateChangeHandler(rate)
    -CAPTION_STABILITY_MS 300
  }
  class TranscriptController {
    +committedPrefix string
    +uncommitted string
    +config Config
    +reconcile(caption) segment[]
    +ingestCaption(caption, source, videoTime)
    +_checkStability(caption) segment[]
    +_createSegment(text, src, reason)
    +reset()
  }
  class SyncController {
    +settings Settings
    +queue caption[8]
    +inflight Promise[3]
    +_generation int
    +ingestCaption(caption)
    +pumpPipeline()
    +processLine(caption, gen)
    +flush(preserveCache)
    +handleRateChange(rate)
  }
  class TimelineScheduler {
    +segments Segment[]
    +currentIndex int
    +generation int
    +cacheWindowS 30
    +LATE_POLICY "drop"
    +addSegment(caption, audio)
    +tick()
    +invalidateStaleGenerations(gen, preserve)
    +startTickMonitor()
  }
  class PersistentCache {
    +name string
    +maxEntries int
    +get(key)
    +set(key, value)
    +hydrate(map)
    +clear()
  }
  class ServiceWorker {
    +TRANSLATE handler
    +TTS_ONLY handler
    +ASR_ENABLE handler
    +engineUrl
  }

  contentScript --> TranscriptController : ingestCaption
  TranscriptController --> SyncController : committed segments
  SyncController --> TimelineScheduler : addSegment
  SyncController --> PersistentCache : set / hydrate
  SyncController --> ServiceWorker : chrome.runtime.sendMessage
```

Citations: `extension/src/popup/content.js:176`, `:307`; `extension/src/popup/transcript_controller.js:189`,
`:312`, `:523`, `:562`, `:855`; `extension/src/popup/sync_controller.js:675-703`, `:1074`, `:1205`,
`:1400`, `:1696`, `:1726`; `extension/src/popup/persistent_cache.js:6`; `extension/src/popup/service_worker.js:392-549`.

### C.3 Sequence diagram — caption → dubbed audio for one phrase

```mermaid
sequenceDiagram
  participant YT as YouTube TextTrack
  participant CS as content.js
  participant TC as TranscriptController
  participant SC as SyncController
  participant SW as service_worker.js
  participant BE as FastAPI /api/v1
  participant TS as TimelineScheduler
  participant AU as Audio element

  YT->>CS: cue text changes (growth/slide/correction)
  CS->>CS: debounce 300ms (CAPTION_STABILITY_MS)
  CS->>TC: ingestCaption(full caption object)
  TC->>TC: reconcile() against committed prefix (append-only)
  TC-->>SC: committed segment(s)
  SC->>SC: enqueue (MAX_QUEUE 8), pumpPipeline (LOOKAHEAD 3)
  SC->>SW: TRANSLATE {text, language, mode}
  SW-->>SC: translated (timeout 15s)
  SC->>SW: TTS_ONLY {text, language, backend}
  SW->>BE: POST /api/v1/tts or /api/v1/tts/piper (timeout 10s)
  BE-->>SW: base64 WAV
  SW-->>SC: audio
  SC->>SC: cache key text|lang|backend + IndexedDB set
  SC->>TS: addSegment(caption, audio) sorted by targetStart
  TS->>TS: tick() every 100ms, generation filter, late check (8s)
  TS->>AU: play at max(now+0.5s, startTime-0.3s) - 0.3s
  AU-->>TS: ended -> onSegmentCompleted -> markCompleted
```

Citations: `extension/src/popup/content.js:18`, `:381`, `:392-408`;
`extension/src/popup/transcript_controller.js:312`; `extension/src/popup/sync_controller.js:1038`,
`:1205`, `:1407`, `:1464`, `:165-278`, `:154-157`, `:443-447`, `:280-301`;
`extension/src/popup/service_worker.js:104`, `:128`; `backend/app/routers/tts.py:63`,
`backend/app/routers/piper.py:95`.

### C.4 State diagram — segment lifecycle under seek / skip / repeat / speed

```mermaid
stateDiagram-v2
  [*] --> committed: reconcile / stability or phrase boundary
  committed --> translating: markTranslating (gen check)
  translating --> synthesizing: markSynthesizing
  synthesizing --> queued: markQueued (audio ready)
  queued --> ready: addSegment (sorted by targetStart)
  ready --> playing: tick() when now >= playAt
  ready --> discarded: generation < current OR lateBy > 8s
  ready --> ready: ratechange -> targetEnd rescaled (targetStart unchanged)
  playing --> completed: audio ended -> onSegmentCompleted
  playing --> discarded: seek/flush (generation bump) or duplicate overlap
  discarded --> [*]
  completed --> [*]

  note right of ready
    LATE_POLICY = 'drop' (static, read in tick)
    MAX_RESCHEDULE_DELAY = 8.0s when 'reschedule'
  end note
  note left of discarded
    backward seek <= 30s: preserveCache=true,
    segments inside cacheWindowS are kept
  end note
```

Citations: `extension/src/popup/transcript_controller.js:650-740` (lifecycle marks),
`extension/src/popup/sync_controller.js:400-470` (`tick`, generation + late policy),
`:654-665` (rate change), `:1696-1724` (flush), `:102-135` (cache-window preservation),
`:389-393` (`LATE_POLICY`, `MAX_RESCHEDULE_DELAY`).

---

## D. §2.3 Design decisions (4)

**D1 — TextTrack captions win over DOM captions; DOM is only a fallback.**
Decision: `readCaption()` returns TextTrack results whenever they are non-empty and never
falls back to DOM in that case (`extension/src/popup/content.js:176-180`, comment
"TextTrack wins — NEVER fall back to DOM if TT has cues").
Reason stated in code/commit: running both readers at once caused double dispatch and a
DOM/TextTrack race (commit `2870061`, "DOM + TextTrack race: both active, double dispatch
→ readCaption(): TextTrack wins").
Consequence: DOM captions are marked `untimed` and carry text in their ID hash, TextTrack
IDs hash timing only (`extension/src/popup/content.js:98-117`, `:119-136`).

**D2 — Append-only committed prefix instead of a mutable transcript buffer.**
Decision: committed words are never rewritten; only the region beyond the committed
word-prefix may be edited, and always as a whole ("latest observation wins")
(`extension/src/popup/transcript_controller.js:300-311`, invariants 1–5).
Reason: a truncating observation used to overwrite `committedPrefix` backwards, silently
dropping already-spoken words (bug table `FINAL_AUDIT_REPORT.md:71`).
Consequence: re-observing identical text mutates only observation counters and can never
emit a duplicate segment (`extension/src/popup/transcript_controller.js:306-308`).

**D3 — Generation counter instead of per-segment cancellation.**
Decision: one integer `_generation` is bumped on flush/seek/language change; every
pipeline result and every scheduler segment is compared against it
(`extension/src/popup/sync_controller.js:1698-1701`, `:1211-1216`, `:414-430`, `:927-938`).
Reason: cancelling individual in-flight TTS/translate requests cannot reach work already
queued in the service worker; discarding by generation covers all superseded positions at
once, which is the "zero contamination" requirement (`extension/src/popup/sync_controller.js:1211-1216`).
Consequence: cost is O(segments) per tick for the discard scan, no per-request teardown.

**D4 — Schedule at ready time (bounded by original caption time), not at caption time.**
Decision: `targetStart = max(now + READY_LEAD(0.5s), caption.startTime − AUDIO_LEAD(0.3s))`
(`extension/src/popup/sync_controller.js:280-301`, comment "SCHEDULE AT READY TIME …
This eliminates the 2-8s lateness").
Reason: by the time translation+TTS finish, the original caption start is usually already
past, so caption-time scheduling produced systematically late audio
(`extension/src/popup/sync_controller.js:283-286`, commit `9fe8939`).
Consequence: a segment arriving later than `LATE_AUDIO_THRESHOLD = 8.0s` is dropped under
`LATE_POLICY='drop'` so catch-up can never become unbounded
(`extension/src/popup/sync_controller.js:381-393`, `:443-447`).

---

## E. §2.4 Traceability matrix

| # | Requirement (from §A) | Implemented at | Verified by | Status |
|---|---|---|---|---|
| FR1 | Caption capture, TextTrack-first | `extension/src/popup/content.js:136-180` | `extension/tests/test_adversarial.js:169` (INV-2 stable IDs), `extension/tests/test_adversarial.js:376` (INV-5 untimed) | Present, node-tested |
| FR2 | Preserve source timing | `extension/src/popup/content.js:98-136` | `extension/tests/test_caption_pipeline.js` (47 pass / 16 fail run 2026-11-12) | Present, suite partially failing |
| FR3 | Append-only committed prefix | `extension/src/popup/transcript_controller.js:300-311` | `extension/tests/test_transcript_regression.js:58-77` (BUG 1/BUG 2) | Present, 27/27 |
| FR4 | Stability-gated commitment | `extension/src/popup/transcript_controller.js:22-25`, `:523-559` | `extension/tests/test_transcript_controller.js` (83/83) | Present, 83/83 |
| FR5 | Translate + TTS per segment | `extension/src/popup/sync_controller.js:1400-1519` | `extension/tests/test_tts_routing.js` (18/18), `extension/tests/test_sarvam_api_key.js` (33/33) | Present, passing |
| FR6 | Speech aligned to source timeline | `extension/src/popup/sync_controller.js:280-301`, `:154-157` | `extension/tests/test_adversarial.js:128` (INV-1 order), `:666` (INV-12 300 ms lead) | Present, 103/103 |
| FR7 | Seek / pause / rate-change handling | `extension/src/popup/content.js:614-641` | `extension/tests/test_ratechange.js` (26/26), `extension/tests/test_recovery_latency.js` (28/28) | Present, passing |
| FR8 | Bounded recovery ≤30 s rewind window | `extension/src/popup/content.js:629-630`, `extension/src/popup/sync_controller.js:102-135` | `extension/tests/test_recovery_latency.js:495-531` | Present, 28/28 |
| FR9 | No contamination from superseded positions | `extension/src/popup/sync_controller.js:414-430`, `:1698-1701` | `extension/tests/test_adversarial.js:509` (INV-8), `:543` (INV-8b) | Present, 103/103 |
| NFR1 | Bounded memory | `extension/src/popup/sync_controller.js:28`, `:701`, `:756` | `extension/tests/test_persistent_cache.js` (20 pass / 11 fail run 2026-11-12) | Implemented; suite failing |
| NFR2 | Bounded diff | `extension/src/popup/transcript_controller.js:49-55` | `extension/tests/test_transcript_controller.js` (83/83) | Present |
| NFR3 | Bounded queues | `extension/src/popup/sync_controller.js:1038-1044`, `:692`, `:698` | `extension/tests/test_adversarial.js:473` (INV-7 checkpoint buffer) | Present |
| NFR4 | Local-first | `extension/src/popup/service_worker.js:1-5` | `extension/tests/test_tts_routing.js` (18/18 endpoint routing) | Present |
| NFR5 | Degraded-mode safety (IDB) | `extension/src/popup/persistent_cache.js:21`, `:70`, `:100-114` | `extension/tests/test_persistent_cache.js` (20/31) | Implemented; 11 failures |
| NFR6 | Observability bounded | `extension/src/popup/sync_controller.js:28`, `:30-39`, `extension/src/popup/metrics_collector.js:15` | `extension/tests/test_metrics.js` (34/34) | Collector tested but not wired (see §I, §M) |

---

## F. §3.1 Progress checkpoints

Git history is date-ordered with two natural work gaps (2026-09-02 → 2026-10-28, and
2026-11-02 → 2026-11-09). The repository contains **no explicit checkpoint labels**, so the
mapping of commits to phase names below is `[INFERRED]` — reasoning: contiguous commit
date clusters separated by multi-day gaps, read against the phase names in
`docs/ENGINEERING_AUDIT.md:1-5` (dated 2026-09-02) and
`docs/superpowers/plans/2026-11-09-revisitable-dubbing-hardening.md:1`.

| Checkpoint | Date range | Commits | % of 48 | Cumulative % | Mapping |
|---|---|---|---|---|---|
| CP1 — Core implementation | 2026-08-30 → 2026-09-02 (`3afbf12` … `30699e5`) | 14 | 29% | 29% | `[INFERRED]` first architecture + caption pipeline + scheduler + first hardening/test wave |
| CP2 — Complete / refine / debug | 2026-10-28 → 2026-11-02 (`eea7ccf` … `e6aec06`) | 27 | 56% | 85% | `[INFERRED]` Piper migration + capture fixes + reconciliation/memory/latency debug |
| CP3 — Consolidation for Phase-1 review | 2026-11-09 → 2026-11-10 (`b0e68e3` … `dfd16c8`) | 7 | 15% | 100% | `[INFERRED]` ratechange, persistent cache, recovery metrics, metrics collector, E2E skeleton, settings, IDB robustness |

Evidence for the ranges: first commit `3afbf12` 2026-08-30 and last commit `dfd16c8`
2026-11-10 (`git log --reverse --date=short`); monthly commit counts 2026-08: 5,
2026-09: 9, 2026-10: 10, 2026-11: 24 (`git log --pretty=%ad --date=short | cut -c1-7 | sort | uniq -c`).
CP3 content is directly citable: `docs/superpowers/plans/2026-11-09-revisitable-dubbing-hardening.md:1`
titles the plan "revisitable-dubbing-hardening" and its tasks are reflected in commits
`b0e68e3` (ratechange), `848fd93` (IndexedDB cache), `99b5c8a` (recovery latency),
`1519313` (metrics collector), `aa37f6c` (E2E skeleton), `95cbeb5` (settings),
`dfd16c8` (IDB robustness).

---

## G. §3.2 Features (12)

### G1 — Revision-aware caption reconciliation
- **What:** reconciles each observation against an append-only committed prefix and an
  editable pending region; identical re-observation changes only counters.
- **Where:** `extension/src/popup/transcript_controller.js:312-464`; invariants
  `extension/src/popup/transcript_controller.js:300-311`.
- **Evidence:** `node extension/tests/test_transcript_regression.js` → 27 passed, 0 failed (run 2026-11-12).

### G2 — Stability-gated commitment and phrase segmentation
- **What:** 300 ms min / 2000 ms max stability, ≥2 observations, phrase release at
  punctuation or max-wait.
- **Where:** `extension/src/popup/transcript_controller.js:22-31`, `:523-559`.
- **Evidence:** `node extension/tests/test_transcript_controller.js` → 83 passed, 0 failed (run 2026-11-12).

### G3 — Timeline scheduler with sorted insertion and 100 ms tick
- **What:** segments inserted by `targetStart`, never by completion order; tick plays,
  skips and discards in one pass.
- **Where:** `extension/src/popup/sync_controller.js:165-278` (insert), `:154-157` (tick monitor), `:400-470` (tick).
- **Evidence:** `node extension/tests/test_adversarial.js` → 103 passed, 0 failed; INV-1 at `extension/tests/test_adversarial.js:128`.

### G4 — Seek / skip handling with 30 s cache window
- **What:** seek ≥0.5 s resets caption state and flushes; backward seeks ≤30 s keep
  cached segments, larger seeks clear everything.
- **Where:** `extension/src/popup/content.js:614-632`, `extension/src/popup/sync_controller.js:1696-1724`, `:102-135`.
- **Evidence:** `node extension/tests/test_recovery_latency.js` → 28 passed, 0 failed; boundary case `extension/tests/test_recovery_latency.js:495-531`.

### G5 — Repeat-safe speech (genuine repeat vs duplicate)
- **What:** identical text at a strictly later cue time commits again, once per
  `(cueTime, text)` signature; `MAX_RECENT_IDS = 200` eviction.
- **Where:** `extension/src/popup/transcript_controller.js:436-455`, `:239-243`, `:34-35`.
- **Evidence:** benchmark trace `repeated-speech` yields 3 commits / 0 duplicates (run output of `node extension/tests/test_benchmarks.js`, 2026-11-12).

### G6 — Playback-rate (speed) handling
- **What:** `targetStart` stays anchored to the video timeline; `targetEnd` is
  stretched/compressed by `1/rate` and a playing segment gets `audio.playbackRate = rate`.
- **Where:** `extension/src/popup/sync_controller.js:654-665`, `extension/src/popup/content.js:635`.
- **Evidence:** `node extension/tests/test_ratechange.js` → 26 passed, 0 failed; case at `extension/tests/test_ratechange.js:291-333`.

### G7 — Generation-based invalidation (no stale audio after seek/skip/language change)
- **What:** generation bumped on flush and language change; scheduler and pipeline both
  drop superseded work.
- **Where:** `extension/src/popup/sync_controller.js:1698-1701`, `:927-938`, `:414-430`, `:1211-1216`.
- **Evidence:** `node extension/tests/test_adversarial.js` → INV-8 `:509`, INV-8b `:543` pass (103/103).

### G8 — Prefetch pipeline (translate + TTS for N+1 while N plays)
- **What:** `LOOKAHEAD = 3` concurrent `processLine` jobs, bounded queue of 8, buffered
  checkpoint retry (max 10).
- **Where:** `extension/src/popup/sync_controller.js:692`, `:1205-1250`, `:1038-1044`, `:698`.
- **Evidence:** `node extension/tests/test_processline_lifecycle.js` → 19 passed, 0 failed.

### G9 — Speculative translation on caption growth
- **What:** translate+TTS start as soon as new words appear; cached audio is reused at
  commit time.
- **Where:** `extension/src/popup/sync_controller.js:865-899`; cache key `extension/src/popup/sync_controller.js:868`.
- **Evidence:** commit `9fe8939` "Ready-time scheduling + speculative translation: cut 3-5s latency"; code present at HEAD.

### G10 — Dual translation + dual TTS routing
- **What:** modes `auto|edge|cloud|off`, engines `piper|sarvam`, service-worker timeouts
  15 s (translate) / 10 s (TTS) / 30 s (stream) / 20 s (ASR).
- **Where:** `README.md:94-96`, `extension/src/popup/service_worker.js:104`, `:128`, `:167`, `:360`.
- **Evidence:** `node extension/tests/test_tts_routing.js` → 18 pass, 0 fail; `node extension/tests/test_translation_mode.js` → 44 passed, 0 failed.

### G11 — IndexedDB persistent translation/TTS cache with LRU eviction
- **What:** memory Maps hydrated from IDB, count-based eviction, memory fallback.
- **Where:** `extension/src/popup/persistent_cache.js:30-45`, `:126-142`, `extension/src/popup/sync_controller.js:759-763`.
- **Evidence:** `node extension/tests/test_persistent_cache.js` → 20 passed, 11 failed (run 2026-11-12) — see §M.

### G12 — Optional ASR fallback for caption-less video
- **What:** opt-in only, offscreen tab-audio capture at 16 kHz / 2 s chunks with a 0.25
  RMS silence gate, backend faster-whisper endpoint.
- **Where:** `extension/src/offscreen.js:212-214`, `extension/src/popup/sync_controller.js:1122-1140`, `backend/app/routers/asr.py:70-102`.
- **Evidence:** `node extension/tests/test_asr_fallback.js` → 46 passed, 1 failed (run 2026-11-12).

---

## H. §3.3 One real before/after optimization

**Optimization: long-session memory/accumulation reduction (commit `9bd7524`,
"Fix memory/accumulation issues causing degradation after 40s", 2026-11-02).**

| Aspect | Before | After | Citation |
|---|---|---|---|
| Translation/TTS LRU size | 50 entries (~5 MB of base64 audio) | 20 entries (~2 MB) | `extension/src/popup/sync_controller.js:756` (comment "Reduced from 50: base64 audio ~100KB each, 20 = ~2MB vs 5MB") |
| Per-segment lifecycle log | 2000 entries | 500 entries | `extension/src/popup/sync_controller.js:28` (comment "Reduced from 2000: each entry has full caption text") |
| Cleanup of stale state | only `ready`/`playing` segments invalidated | all non-`completed` states invalidated | `extension/src/popup/sync_controller.js:110-116` (`stillProcessing` covers `translating`/`synthesizing`, `shouldDiscard` includes `!preserveCacheWindow`) |
| Periodic cleanup | none (unbounded growth) | `setInterval(..., 30000)` trimming log and old signatures | `extension/src/popup/sync_controller.js:701`, `:1736-1755` |
| Unload timers | leaked on navigation | `pagehide`/`beforeunload` reset caption state | `extension/src/popup/content.js:657-663` |

Quantified effect as recorded by the commit body: memory pressure from growing caches/logs
caused GC pauses that affected audio timing; after the change the commit reports
"175 extension + 111 backend = 286 tests" passing (commit `9bd7524` body). Independent
re-run on 2026-11-12 of the suites that cover this area: `test_metrics.js` 34/0,
`test_adversarial.js` 103/0, `test_recovery_latency.js` 28/0 — but `test_persistent_cache.js`
20/11 and `test_caption_pipeline.js` 47/16 currently fail (§M).

---

## I. §3.4 Deviations from plan/docs

1. **`manifest.json` at HEAD does not load `persistent_cache.js`; the working tree fix is
   uncommitted.** HEAD (`dfd16c8`) content_scripts list is
   `["popup/transcript_controller.js", "popup/sync_controller.js", "popup/content.js"]`
   (`git show dfd16c8:extension/src/manifest.json`, line 16), while `SyncController`
   constructs `new PersistentCache(...)` unconditionally
   (`extension/src/popup/sync_controller.js:759-760`) → `ReferenceError` on a real
   content-script load. The on-disk file already contains the added
   `"popup/persistent_cache.js"` entry (`extension/src/manifest.json:16`) as an **uncommitted**
   modification (`git diff` shows only `manifest.json` and `popup.js` modified); those
   working-tree changes were left untouched.
2. **`latePolicy` setting has no runtime effect.** The settings handler writes
   `this.scheduler.latePolicy` (`extension/src/popup/sync_controller.js:965-974`), but
   `tick()` switches on the static field `TimelineScheduler.LATE_POLICY`
   (`extension/src/popup/sync_controller.js:443`), which is always `'drop'`
   (`extension/src/popup/sync_controller.js:389`).
3. **`persistentCache` toggle only logs.** The change handler records the boolean and
   prints a message (`extension/src/popup/sync_controller.js:983-987`), yet `processLine`
   persists unconditionally (`extension/src/popup/sync_controller.js:1446`, `:1509`).
4. **`_initPromise` is created but never awaited.** `this._initPromise =
   this._initializePersistentCaches()` (`extension/src/popup/sync_controller.js:763`);
   no `await`/`.then` on it anywhere in the file (grep: single occurrence), despite the
   constructor comment about hydrating memory maps (`extension/src/popup/sync_controller.js:761`).
5. **`MetricsCollector` is never wired into the extension.** The class is defined and
   exported (`extension/src/popup/metrics_collector.js:5`, `:85`), but it is referenced
   only by `extension/tests/test_metrics.js:60`; it is in neither
   `extension/src/manifest.json:16` nor `extension/src/popup/popup.html:147` (the popup
   loads only `popup.js`).
6. **Phrase-limit config conflict.** `TranscriptController.CONFIG.MAX_PHRASE_WAIT_MS = 2000`
   (`extension/src/popup/transcript_controller.js:28`) is overridden to `1500` by
   `SyncController` (`extension/src/popup/sync_controller.js:783`) because
   `this.config = { ...CONFIG, ...options.config }`
   (`extension/src/popup/transcript_controller.js:191`) — reintroducing exactly the
   `MAX_PHRASE_WAIT_MS (1500) < MAX_STABILITY_MS (2000)` condition that commit `2870061`
   says it fixed. `MAX_PHRASE_CHARS` is defined in both places
   (`extension/src/popup/transcript_controller.js:27`, `extension/src/popup/sync_controller.js:782`)
   but no read site exists in either file (grep: 4 occurrences, all definitions/overrides).
7. **Ducking default disagrees across three sources.** Code default `ducking: 1`
   (`extension/src/popup/sync_controller.js:678`), popup default `ducking: 10`
   (`extension/src/popup/popup.js:35`), README `1%` (`README.md:99`).
8. **Language count disagrees.** README advertises 6 Indic languages
   (`README.md:12`, `README.md:79`), but `PIPER_VOICES` maps only `te-IN`, `hi-IN`,
   `ml-IN`, `mr-IN` (`backend/app/services/piper_models.py:43-48`); `docs/ENGINEERING_AUDIT.md:11`
   records "kn-IN/ta-IN unsupported (no Piper voice)".
9. **Documented test counts are stale.** `IMPLEMENTATION_REPORT.md:63` and `:241` claim
   `test_caption_pipeline.js` 69/69; actual run 2026-11-12 is 47 passed / 16 failed.
   `FINAL_AUDIT_REPORT.md:97` and `:101` claim 69 and 47 for that suite and ASR; actual
   `test_asr_fallback.js` is 46/1. `FINAL_AUDIT_REPORT.md:104` claims
   `test_regression_live_logs.js` 19 passed; actual run is 25 passed / 0 failed (suite grew).
   `FINAL_AUDIT_REPORT.md:363-366` totals "462 … all passing"; re-running those same 11
   suites on 2026-11-12 gives 2 failing (`test_caption_pipeline.js` 47/16,
   `test_asr_fallback.js` 46/1), and outside that list `test_persistent_cache.js` (20/11),
   `test_word_loss_regression.js` (crash) and `test_browser_e2e.js` (crash) also fail.
10. **Benchmark table disagrees with the current run.** `FINAL_AUDIT_REPORT.md:194` reports
    `sliding-window / fixed-current` as `frag 0, p50 1.10s` and `:210` reports
    `flapping-captions / fixed-current` as `1 commit, frag 1`; the 2026-11-12 run prints
    `sliding-window fixed-current: commits 4, frag 3, p50 2.60s` and
    `flapping-captions fixed-current: commits 2, frag 2, p50 0.60s`. The current run does
    match `README.md:127-134` for progressive-growth, sliding-window and repeated-speech.
11. **`content.js` sends an undefined `tabId`.** `chrome.runtime.sendMessage({type:
    'REGISTER_YOUTUBE_TAB', tabId: tabId})` (`extension/src/popup/content.js:669`) — no
    `tabId` is declared in the file (grep: single occurrence, this line); the failure is
    swallowed by the surrounding `try`/`catch` (`extension/src/popup/content.js:674-676`).
    The service worker therefore relies on its `chrome.tabs.query` fallback
    (`extension/src/popup/service_worker.js:46-51`).
12. **`docs/ENGINEERING_AUDIT.md` is stale.** Header says "Source: … @ 2026-09-02"
    (`docs/ENGINEERING_AUDIT.md:3`) while its matrix still says "no scheduler"
    (`docs/ENGINEERING_AUDIT.md:20`) and "Missing `tabs` permission"
    (`docs/ENGINEERING_AUDIT.md:9`); the current manifest
    has `"tabs"` (`extension/src/manifest.json:6`) and `TimelineScheduler` exists
    (`extension/src/popup/sync_controller.js:11`).
13. **`checkDrift()` is deliberately empty.** Documented drift compensation
    (`docs/ENGINEERING_AUDIT.md:20`) is not executed: the method body is a comment only
    ("B2: Disabled — playbackRate changes desync targetStart/targetEnd")
    (`extension/src/popup/sync_controller.js:649-652`).
14. **The hardening plan's checkboxes were never updated.** 37 of 42 task steps remain
    `- [ ]` in `docs/superpowers/plans/2026-11-09-revisitable-dubbing-hardening.md`
    (e.g. `:91` "Implement `TimelineScheduler.handleRateChange`" is unchecked while
    `extension/src/popup/sync_controller.js:654` implements it, and `:167`/`:181` cache
    steps are unchecked while `extension/src/popup/sync_controller.js:1446` persists);
    only 5 boxes are ticked. So the plan file under-reports what the code actually does.

---

## J. §4.1 / §4.2 Tests

### J.1 Test inventory and run results (all run 2026-11-12, `node extension/tests/<file>`)

| Suite | Result | Exit code |
|---|---|---|
| `extension/tests/test_adversarial.js` | 103 passed, 0 failed | 0 |
| `extension/tests/test_asr_fallback.js` | 46 passed, 1 failed (`no TTS/ASR side effects on ingest alone`) | 1 |
| `extension/tests/test_behavioral.js` | 10 `✓` markers, no summary line (documented quirk `FINAL_AUDIT_REPORT.md:103`) | 0 |
| `extension/tests/test_benchmarks.js` | full table + stability grid printed, 0 sanity failures | 0 |
| `extension/tests/test_browser_e2e.js` | crash: `Cannot find module './fixtures/server.js'` | 1 |
| `extension/tests/test_caption_pipeline.js` | 47 passed, 16 failed | 1 |
| `extension/tests/test_metrics.js` | 34 passed, 0 failed | 0 |
| `extension/tests/test_persistent_cache.js` | 20 passed, 11 failed (IDB "hydrate" expectations `got undefined`) | 1 |
| `extension/tests/test_processline_lifecycle.js` | 19 passed, 0 failed | 0 |
| `extension/tests/test_ratechange.js` | 26 passed, 0 failed | 0 |
| `extension/tests/test_recovery_latency.js` | 28 passed, 0 failed | 0 |
| `extension/tests/test_regression_live_logs.js` | 25 passed, 0 failed | 0 |
| `extension/tests/test_sarvam_api_key.js` | 33 passed, 0 failed | 0 |
| `extension/tests/test_transcript_controller.js` | 83 passed, 0 failed | 0 |
| `extension/tests/test_transcript_regression.js` | 27 passed, 0 failed | 0 |
| `extension/tests/test_translation_mode.js` | 44 passed, 0 failed | 0 |
| `extension/tests/test_tts_routing.js` | 18 pass, 0 fail | 0 |
| `extension/tests/test_word_loss_regression.js` | crash `ReferenceError: PersistentCache is not defined`, 2 visible FAILs | 1 |

Node total from these runs: **553 assertions passed, 28 failed** across the 14 suites that
print a summary line (`103+46+47+34+20+19+26+28+25+33+83+27+44+18` passed; failures =
`1 + 16 + 11`), plus 10 `✓` markers in `test_behavioral.js` (no summary line, documented
at `FINAL_AUDIT_REPORT.md:103`) and 2 FAILs printed by `test_word_loss_regression.js`
before it crashed.

Backend tests — **counted from source, NOT executed**: `grep -c 'check('` gives
`backend/tests/test_asr.py` 37, `backend/tests/test_http_integration.py` 33,
`backend/tests/test_sarvam_tts.py` 13 (83 `check(` sites total), while
`backend/tests/test_piper.py` uses `def test` + an `assert_` helper instead
(`grep -c 'def test'` → 8, `grep -c 'assert'` → 44). The four suites total 650 lines
(`wc -l backend/tests/*.py`). The documentation claim "Backend: 123 tests"
(`FINAL_AUDIT_REPORT.md:364`) was not re-verified by execution.

Nature of the suites: they execute the **real** source files inside `vm` sandboxes with a
stubbed `chrome`/DOM/audio harness — e.g. `extension/tests/test_ratechange.js:11-13` reads
`content.js`, `sync_controller.js`, `persistent_cache.js` from disk and runs them
(`extension/tests/test_ratechange.js:40-60`), and `extension/tests/test_metrics.js:10,60`
does the same for `metrics_collector.js`.

### J.2 Worked case T1 — append-only committed prefix survives a truncating correction

- **Input (setup):** `committedPrefix = 'Hello world'`, `committedWords = ['Hello','world']`,
  `uncommitted = ''`, then a new observation `{text:'Hello', startTime:0, endTime:3}`
  (`extension/tests/test_transcript_regression.js:64-71`).
- **Operation:** `tc.reconcile(cap2)` (`extension/tests/test_transcript_regression.js:72`).
- **Expected:** `committedPrefix` stays `'Hello world'` — the already-spoken words are not
  rewritten backwards (`extension/tests/test_transcript_regression.js:76-77`).
- **Actual (run 2026-11-12):** assertion
  `committedPrefix NOT overwritten backwards by truncation` passed; suite ended
  27 passed, 0 failed.
- **Requirement covered:** FR3 (`extension/src/popup/transcript_controller.js:300-302`),
  zero content loss for already-committed speech.

### J.3 Worked case T2 — 30 s rewind boundary (bounded recovery)

- **Input:** segment `seg-1` with `targetStart = 40`, video at `currentTime = 40`, then a
  backward seek to `10` (exactly 30 s) (`extension/tests/test_recovery_latency.js:498-511`).
- **Operation:** `env.controller.flush(true)` with `preserveCache = true`
  (`extension/tests/test_recovery_latency.js:513`); threshold computed as `10 − 30 = −20`,
  so `targetStart 40 < −20` is false → segment preserved
  (`extension/tests/test_recovery_latency.js:514-516`).
- **Expected:** `seg-1` still `ready`/`playing` (preserved); a 30.1 s backward seek
  (`currentTime = 9.9`, `flush(false)`) removes `seg-2`
  (`extension/tests/test_recovery_latency.js:519-531`).
- **Actual (run 2026-11-12):** both assertions passed; suite ended 28 passed, 0 failed.
- **Requirement covered:** FR8, bounded recovery at exactly the cache-window boundary
  (`extension/src/popup/content.js:629-630`, `extension/src/popup/sync_controller.js:110-116`).

### J.4 Worked case T3 — TTS completion order never determines playback order

- **Input:** three captions A(10–12), B(12–14), C(14–16) added **out of order** B→C→A to
  simulate out-of-order TTS completion (`extension/tests/test_adversarial.js:131-137`).
- **Operation:** `sched.addSegment(...)` three times, then `video.currentTime = 10/12/14`
  with `sched.tick()` at each step (`extension/tests/test_adversarial.js:147-157`).
- **Expected:** internal order `A,B,C`; `targetStart` = 10, 12, 14; at t=10 A is `playing`
  and B is `ready`; final playback order string `A,B,C`
  (`extension/tests/test_adversarial.js:139-146`, `:159`).
- **Actual (run 2026-11-12):** all assertions passed, `INV-1: PASS`; suite ended
  103 passed, 0 failed.
- **Requirement covered:** FR6 + FR9 — monotonic timeline ordering independent of
  pipeline completion, and no segment from an earlier position leaking into a later one
  (`extension/src/popup/sync_controller.js:165`, `:400-407`).

### J.5 Test summary

- 13 of 18 Node suites exit 0 with no failures (`adversarial`, `behavioral`, `benchmarks`,
  `metrics`, `processline_lifecycle`, `ratechange`, `recovery_latency`,
  `regression_live_logs`, `sarvam_api_key`, `transcript_controller`,
  `transcript_regression`, `translation_mode`, `tts_routing`); 5 exit 1:
  `asr_fallback` (1 assert), `caption_pipeline` (16), `persistent_cache` (11),
  `word_loss_regression` (crash `ReferenceError: PersistentCache is not defined` after 2
  FAILs) and `browser_e2e` (crash `Cannot find module './fixtures/server.js'`; real path is
  `extension/tests/e2e/fixtures/server.js`).
- Coverage of the fixed problem statement: seek/recovery (28), generation invalidation
  (103), transcript correctness (27+83), rate change (26), live-log regression (25),
  lifecycle (19) — i.e. every FR in §A has at least one green suite.
- **No claim of browser-verified behaviour is made**: browser/E2E verification is
  explicitly blocked ("Blocked — no Chrome/WebDriver in this environment, and
  `tabCapture` requires a popup user gesture", `FINAL_AUDIT_REPORT.md:238-240`).

---

## K. §4.3 Bugs fixed (8)

1. **`normalizeText` out of scope → captions never dispatched.** `normalizeText` was local
   to `maybeDispatch` but referenced from `onCaptionObserved`'s debounce callback, so every
   fire threw `ReferenceError: normalizeText is not defined` and no TTS request was made.
   Fix: hoisted to module scope (commit `4a1b630`, 2026-10-28; current definition
   `extension/src/popup/content.js:24`).
2. **DOM caption ID collision → repeated corrections and audio cutoffs.**
   `makeUntimedCaption` hashed `(0, 0)` without text, so all DOM captions shared
   `dom-untimed-gsm0o8`; each new caption looked like a correction of the previous one and
   killed the playing audio. Fix: include text in the hash (commit `ac0d5a5`, 2026-10-28;
   current hash `extension/src/popup/content.js:87-96`, ID prefix `:131`).
3. **Progressive caption growth produced duplicate speech.** YouTube renders cues
   incrementally (`H` → `He` → `Hello`); hashing text meant each growth was a new ID that
   bypassed dedup. Fix: hash timing only, and wait 300 ms of text stability before
   dispatch (commits `0143aed` and `4055f23`, 2026-10-28; current
   `extension/src/popup/content.js:87-96` and `:18`, `:392-408`).
4. **Segments with future play times never played.** `tick()` was event-driven only and
   the tick monitor started only on the `play` event, which does not fire when the video
   was already playing. Fix: start the 100 ms monitor when a ready segment's time has not
   arrived (commit `b856090`, 2026-10-28; current start sites
   `extension/src/popup/sync_controller.js:517`, `:550`, monitor `:154-157`).
5. **Audio cut off mid-play during duplicate detection.** The duplicate loop skipped
   `discarded`/`completed` but not `playing`, so a new overlapping segment paused and
   cleared the segment currently playing. Fix: skip `playing` segments and skip adding the
   new segment when a playing one overlaps (commit `161c0ae`, 2026-10-28; current loop
   `extension/src/popup/sync_controller.js:165-278`).
6. **TDZ `ReferenceError` on every Phase-2 segment.** `processLine()` used `backend` before
   its `const` declaration, throwing on every dispatch so all lifecycle calls silently
   no-opped. Fix: hoisted the declaration before `markTranslating`
   (`FINAL_AUDIT_REPORT.md:79`; current declaration
   `extension/src/popup/sync_controller.js:1455`, first use `:1459`); covered by
   `extension/tests/test_processline_lifecycle.js` (19/19) which asserts
   "TDZ: processLine must not throw ReferenceError for Phase-2 segments".
7. **2×/chipmunk voice, word loss and forced timing.** `LATE_POLICY='compress'` set
   `playbackRate` to 1.5×, double diffing (content.js + TranscriptController) dropped
   words, `LATE_AUDIO_THRESHOLD` of 5 s was too tight, and DOM+TextTrack double dispatch.
   Fixes: policy → `'drop'`, single owner of diffing, threshold → 8.0 s, TextTrack wins
   (commit `2870061`, 2026-11-02; current values
   `extension/src/popup/sync_controller.js:381-389`, `extension/src/popup/content.js:176-180`).
8. **Degradation after ~40 s of playback.** Unbounded caches/logs and stale-generation
   segments caused GC pauses and scheduler interference. Fixes: cache 50→20, log 2000→500,
   broaden invalidation to all non-completed states, add 30 s periodic cleanup and unload
   handlers (commit `9bd7524`, 2026-11-02; current
   `extension/src/popup/sync_controller.js:756`, `:28`, `:110-116`, `:701`,
   `extension/src/popup/content.js:657-663`).

Also documented and fixed (not counted above, cited for completeness): cue-change
fragmentation ("Bug 12", 7 fragments → 3-4 phrases, commit `51c4847` and
`FINAL_AUDIT_REPORT.md:83`), stale committed transcript from partial-word anchoring
("Bug 13", `FINAL_AUDIT_REPORT.md:85`), sliding-window false `replace` relation
("Bug 11", `FINAL_AUDIT_REPORT.md:81`), and 14 audited transcript defects
(`FINAL_AUDIT_REPORT.md:66-79`).

---

## L. §4.4 Module boundaries and seams

`[INFERRED]` — the repository contains no module-boundary diagram; the boundary below is
read off the manifest load order, the message router and the callback wiring.

**Boundary `[INFERRED]` (reasoning: `extension/src/manifest.json:16` loads four scripts in
a fixed order and each file only communicates with its neighbours through documented
globals/messages):**

```
content.js            → capture + viewer-action events only (DOM/TextTrack in, captions out)
   │  caption objects, chrome.runtime messages
   ▼
transcript_controller.js → all text truth (committed prefix, stability, phrase split)
   │  committed segment objects + lifecycle marks
   ▼
sync_controller.js      → all pipeline orchestration + all time truth (TimelineScheduler)
   │  chrome.runtime.sendMessage
   ▼
service_worker.js       → network/provider boundary (translate, TTS, ASR)
   ├── offscreen.js     → page-context Chrome Translator + tab-audio capture
   └── backend/app/*    → FastAPI: Piper TTS, Sarvam, faster-whisper
persistent_cache.js     → side store used by sync_controller (IDB), not in the call path
metrics_collector.js    → standalone; no production caller (§I.5)
```

**Seams (observable, testable join points):**

1. **Global exports at file tails** — `window.TranscriptController`
   (`extension/src/popup/transcript_controller.js:897`, `:907`), `window.__aakashvani = new SyncController()`
   (`extension/src/popup/sync_controller.js:1758`), `window.PersistentCache`
   (`extension/src/popup/persistent_cache.js:259`), `window.MetricsCollector`
   (`extension/src/popup/metrics_collector.js:85`). The tests exploit exactly these seams
   (`extension/tests/test_metrics.js:62`).
2. **Callback hooks on the scheduler** — `onSegmentCompleted`, `onSegmentPlaying`,
   `onSegmentPlaybackTiming`, `onSegmentMissed`, `onStaleDrop`
   (`extension/src/popup/sync_controller.js:41-53`) let the pipeline observe playback
   without the scheduler knowing about translation.
3. **TranscriptController callbacks** — `onHealthChange`, `onError`, `onSpeculativeTranslate`
   (`extension/src/popup/sync_controller.js:788-799`, `:865`).
4. **`chrome.runtime` message router** — the single network seam, switch on `msg.type`
   (`extension/src/popup/service_worker.js:392-549`); tests fake `chrome.runtime.sendMessage`.
5. **Video element event seam** — `bindVideo()` attaches `seeked/pause/play/timeupdate/ratechange`
   and stores refs for removal (`extension/src/popup/content.js:637-643`), which is what makes
   listener-count invariants testable (`extension/tests/test_adversarial.js:405` INV-6).
6. **Generation counter as the invalidation seam** — `setGeneration()` on the scheduler
   (`extension/src/popup/sync_controller.js:53-55`) and `_generation` on the controller are
   the one shared signal that ties seek, language switch and in-flight work together
   (`extension/src/popup/sync_controller.js:1698-1701`, `:927-933`).

---

## M. §5.2 Pending work

No `TODO` / `FIXME` / `HACK` / `XXX` markers exist in `extension/src`, `backend/app`,
`docs/` or `README.md` (grep across those trees returned no matches on 2026-11-12), so
pending work is derived from failing suites, unwired modules and disabled/ignored code:

1. **Fix `test_caption_pipeline.js` (16 failures).** Includes "identical overlapping
   segment not added while playing — got 2, expected 1", "new speech preserved — got
   'Hello world this is a test'", "missing capture time falls back to video.currentTime —
   got 25.5, expected 25" (run 2026-11-12). `IMPLEMENTATION_REPORT.md:63` still claims
   69/69.
2. **Fix `test_persistent_cache.js` (11 failures)** — every "hydrated" expectation returns
   `undefined` (translation map second entry, tts map hydrated/second entry, reopen
   hydration), i.e. the IDB→memory hydration path does not complete in the harness
   (run 2026-11-12). Related: `_initPromise` is never awaited
   (`extension/src/popup/sync_controller.js:763`).
3. **Fix `test_word_loss_regression.js`** — crashes `ReferenceError: PersistentCache is not
   defined` and reports `dup=1049` committed words (run 2026-11-12); the suite does not load
   `persistent_cache.js` the way the other sandboxes do (compare
   `extension/tests/test_ratechange.js:231-232`).
4. **Fix `test_asr_fallback.js` failing assertion** — "no TTS/ASR side effects on ingest
   alone" (run 2026-11-12); `FINAL_AUDIT_REPORT.md:101` still records 47/47.
5. **Repair the E2E harness** — `test_browser_e2e.js` cannot find `./fixtures/server.js`
   (real path `extension/tests/e2e/fixtures/server.js`), so `aa37f6c`'s "E2E harness
   skeleton" cannot run; real-browser verification remains blocked
   (`FINAL_AUDIT_REPORT.md:236-242`).
6. **Wire `MetricsCollector`** — defined and unit-tested but instantiated nowhere in
   production code and absent from `extension/src/manifest.json:16` and
   `extension/src/popup/popup.html:147`; the plan's own steps for this are still
   unchecked: `docs/superpowers/plans/2026-11-09-revisitable-dubbing-hardening.md:344`
   ("Step 3: Wire into `SyncController`") and `:368` ("Step 4: Expose report").
7. **Make the `latePolicy` and `persistentCache` settings functional** — see §I.2 and §I.3;
   either read `this.latePolicy` in `tick()` (`extension/src/popup/sync_controller.js:443`)
   or gate persistence (`extension/src/popup/sync_controller.js:1446`, `:1509`).
8. **Resolve the `MAX_PHRASE_WAIT_MS` 1500-vs-2000 conflict** (§I.6) and give
   `MAX_PHRASE_CHARS` an actual read site.
9. **Reconcile documentation with reality** — stale counts in `FINAL_AUDIT_REPORT.md:89-104`
   and `:362-366`, `IMPLEMENTATION_REPORT.md:63`, `:241`, the benchmark table at
   `FINAL_AUDIT_REPORT.md:183-216`, `docs/ENGINEERING_AUDIT.md:3-20`, and the README
   language/ducking claims (`README.md:12`, `README.md:99`).
10. **Run the backend pytest suites** — they were only counted here (§J.1); no execution
    evidence exists in this run.
11. **Land or revert the two uncommitted working-tree edits** (`extension/src/manifest.json`,
    `extension/src/popup/popup.js`) — at HEAD the extension still lacks
    `persistent_cache.js` (§I.1).

---

## N. §5.3 / §5.4 Hardest problem and algorithm

### N.1 The hardest problem (§5.3)

**Reconciling non-monotonic observations into a monotonic, dub-safe transcript.**
Captions arrive as *edits* to a sliding window (growth, slide, truncation, correction,
flapping, genuine repeat), while the audio side is *append-only* — once a phrase has been
sent to TTS it can never be unsaid (`extension/src/popup/transcript_controller.js:300-302`).
On top of that the viewer can seek, skip, repeat or change speed at any moment, which
invalidates positions but must not invalidate already-correct speech or leak audio from a
superseded position (`extension/src/popup/sync_controller.js:1698-1701`, `:414-430`).
The core difficulty is deciding, for every observation, **which words are genuinely new**
(committed), **which are still mutable** (pending), and **whether a repeat is a duplicate
or real speech** — while keeping the work bounded so a 300 ms stability window can be met
(`extension/src/popup/transcript_controller.js:304-310`). Failure modes observed in
history: silent word loss (Bug 2, `FINAL_AUDIT_REPORT.md:71`), duplicated rolling captions
(Bug 11, `FINAL_AUDIT_REPORT.md:81`), fragmented speech (Bug 12, `FINAL_AUDIT_REPORT.md:83`)
and late/stale audio (Bug 14, `FINAL_AUDIT_REPORT.md:87`).

### N.2 Algorithm (§5.4) — revision-aware reconcile + generation-gated scheduling

```text
# ---- Phase 1: capture (content.js) ----
onCaptionObserved(cue):
    cap = TextTrack ? makeCaption(cue) : makeUntimedCaption(text, video.currentTime)
    debounce cap.text per ID until unchanged for CAPTION_STABILITY_MS = 300 ms   # content.js:18, :392
    emit full displayText to ingestCaption (no delta)                            # content.js:381

# ---- Phase 2: reconcile (transcript_controller.js:312) ----
reconcile(cap):
    newWords  = tokens(cap.text)
    committed = committedWords                       # APPEND-ONLY, never shrinks   :300
    pending   = tokens(uncommitted)

    k = wordPrefixLen(committed, newWords)           # exact-word match on anchor    :53
    active = newWords[k:]                            # only region beyond prefix may change

    if new cue (cap.startTime != lastCueStart):       # cue change                    :331-361
        pending = pending ++ overlapFix(active)       # append residual, keep timer   :51c4847
    else:
        rel = relation(pending, active)               # judged vs PENDING ONLY        :81 (Bug 11)
        if rel == same:   observations += 1           # text untouched                :306
        if rel == growth: pending = active            # YouTube appended words
        if rel in {replace, truncation}: pending = active   # latest observation wins :309

    if cap.startTime > maxCommittedCueTime and normalize(cap) == lastCommitted:
        emit segment('genuine-repeat')                # once per (cueTime,text)       :436-455

    if stable(pending) for >= MIN_STABILITY_MS(300) and observations >= MIN_OBSERVATIONS(2)
       or age(pending) >= MAX_STABILITY_MS(2000)
       or pending ends with strong punctuation:
        emit segment(pending)                          # commit -> append to committed :487-519
        maxCommittedCueTime = cap.startTime
    else:
        return null                                    # keep waiting

# ---- Phase 3: pipeline (sync_controller.js:1205) ----
enqueue(seg):  if queue.size >= 8: dropOldest()        # bounded queue                 :1038
pumpPipeline(): while inflight < LOOKAHEAD(3) and queue not empty:
    gen = _generation
    r = processLine(seg, gen)                          # translate (cache key text|lang|mode)
                                                       # + TTS    (cache key text|lang|backend)
    if gen != _generation: revoke audio; DROP          # superseded by seek/skip/lang :1210
    scheduler.addSegment(seg, r.audio)                 # insert sorted by targetStart  :165

# ---- Phase 4: schedule (sync_controller.js:400) ----
addSegment: targetStart = max(now + READY_LEAD(0.5), cap.startTime - AUDIO_LEAD(0.3))  :280
tick() every 100 ms:
    if |now - lastVideoTime| > 1.5: currentIndex = 0; restart monitor              # :401-407
    for seg from currentIndex:
        if seg.generation < current: discard; advance                            # :414-430
        if lateBy > LATE_AUDIO_THRESHOLD(8.0): apply LATE_POLICY ('drop')         # :441-447
        if now >= targetStart - 0.3 and state == ready: play; onSegmentPlaying    # :587
        if state in {completed, discarded}: advance

# ---- Phase 5: viewer action (content.js:614) ----
onSeeked(delta >= 0.5):
    preserve = (direction == backward and distance <= 30)
    flush(preserve): _generation += 1                                            # :1698
                     invalidateStaleGenerations(gen, preserve)                   # :102
                       discard if seg.generation < gen
                              and state not in {completed, discarded}
                              and (targetStart < now - 30 or stillProcessing or not preserve)
                     queue.clear; caches.clear; transcriptController.reset()      # :1706-1724
onRateChange(rate): targetEnd = targetStart + (targetEnd-targetStart)/rate        # :660
                    playing.audio.playbackRate = rate                            # :662
```

### N.3 Complexity

| Step | Cost | Bound / justification |
|---|---|---|
| `wordPrefixLen` / `wordDiff` | O(n·m) | bounded by `MAX_DIFF_LEN = 300` → ≤ 90 000 cell ops per observation (`extension/src/popup/transcript_controller.js:49-55`) |
| `reconcile` (relation + anchor) | O(W) for W active words | active region is only words beyond the committed prefix (`extension/src/popup/transcript_controller.js:315-317`) |
| repeat/dedup lookup | O(1) amortized | map keyed by `(cueTime, text)`, evicted at `MAX_RECENT_IDS = 200` (`extension/src/popup/transcript_controller.js:34-35`, `:436-455`) |
| `enqueue` | O(1) amortized | array push + shift, hard cap 8 (`extension/src/popup/sync_controller.js:1038-1044`) |
| `pumpPipeline` | O(K) per completion, K = LOOKAHEAD = 3 | bounded inflight, self-re-scheduling (`extension/src/popup/sync_controller.js:1206`, `:1244`) |
| `processLine` cache hits | O(1) lookup, O(1) evict | LRU Maps capped at `_cacheMax = 20` (`extension/src/popup/sync_controller.js:756`, `:1455-1462`) |
| `addSegment` insertion | O(S) scan + O(S) splice | S = live segments; S itself bounded by 30 s cache window + discard on tick (`extension/src/popup/sync_controller.js:165-278`, `:22`) |
| `tick` per pass | O(S − currentIndex) | single forward pass, index never rewinds except on seek (`extension/src/popup/sync_controller.js:400-470`) |
| `invalidateStaleGenerations` | O(S) per seek | one array sweep; seeks are user-frequency, not per-frame (`extension/src/popup/sync_controller.js:102-135`) |
| periodic cleanup | O(1) amortized every 30 s | trims log to 500, evicts old signatures (`extension/src/popup/sync_controller.js:1736-1755`) |

Space: O(W + S + C) where W = committed words (grows with video length), S ≤ segments in
the 30 s window, C = 20 cached entries × ~100 KB (`extension/src/popup/sync_controller.js:756`).

---

## O. Numbers

### O.1 Repository

| Number | Value | Source |
|---|---|---|
| HEAD commit | `dfd16c8` | `git rev-parse --short HEAD` |
| Total commits | 48 | `git log --oneline \| wc -l` |
| First / last commit | `3afbf12` 2026-08-30 / `dfd16c8` 2026-11-10 | `git log --reverse --date=short`, `git log -1 --date=short` |
| Commits per month | 5 (08) · 9 (09) · 10 (10) · 24 (11) | `git log --pretty=%ad --date=short \| cut -c1-7 \| sort \| uniq -c` |
| Extension source LOC | 4 873 lines across 8 JS files (7 in `extension/src/popup/` + `extension/src/offscreen.js`) | `wc -l` |
| Largest source file | `sync_controller.js` 1 758 lines | `wc -l extension/src/popup/sync_controller.js` |
| Backend app LOC | 1 595 lines (app + routers + services) | `wc -l backend/app/**/*.py` |
| Extension test LOC / files | 6 912 lines / 18 files | `wc -l extension/tests/*.js` |
| Backend test LOC / files | 650 lines / 4 files | `wc -l backend/tests/*.py` |
| Uncommitted files | 2 modified (`manifest.json`, `popup.js`) + 4 untracked | `git status --porcelain` |
| TODO/FIXME/HACK markers | 0 | grep over `extension/src`, `backend/app`, `docs`, `README.md` |

### O.2 Timing / scheduling constants (all at HEAD)

| Constant | Value | Source |
|---|---|---|
| Caption stability debounce | 300 ms | `extension/src/popup/content.js:18` |
| MIN / MAX stability | 300 ms / 2000 ms | `extension/src/popup/transcript_controller.js:23-24` |
| MIN observations | 2 | `extension/src/popup/transcript_controller.js:25` |
| MAX_PHRASE_WAIT_MS (override in effect) | 1500 ms (vs 2000 in CONFIG) | `extension/src/popup/sync_controller.js:783` vs `extension/src/popup/transcript_controller.js:28` |
| AUDIO_LEAD | 0.3 s | `extension/src/popup/sync_controller.js:378` |
| READY_LEAD | 0.5 s | `extension/src/popup/sync_controller.js:286` |
| LATE_AUDIO_THRESHOLD | 8.0 s (was 5.0) | `extension/src/popup/sync_controller.js:381-383` |
| LATE_POLICY | `'drop'` (static) | `extension/src/popup/sync_controller.js:389` |
| MAX_RESCHEDULE_DELAY | 8.0 s | `extension/src/popup/sync_controller.js:393` |
| Seek detection threshold (tick) | 1.5 s | `extension/src/popup/sync_controller.js:401` |
| Flush threshold (content) | 0.5 s | `extension/src/popup/content.js:622` |
| Tick monitor period | 100 ms | `extension/src/popup/sync_controller.js:156` |
| Backward-seek cache window | 30 s | `extension/src/popup/content.js:629`, `extension/src/popup/sync_controller.js:22` |
| Periodic cleanup | 30 000 ms | `extension/src/popup/sync_controller.js:701` |
| STALE_CAPTION_MS / ASR_FALLBACK_MS | 5 000 / 8 000 ms | `extension/src/popup/transcript_controller.js:30-31` |
| ASR retry cooldown | 30 000 ms | `extension/src/popup/sync_controller.js:1120` |
| ASR backoff | min(180 s, 2^n × 10 s) | `extension/src/popup/sync_controller.js:1127` |

### O.3 Bounds / sizes

| Bound | Value | Source |
|---|---|---|
| LOOKAHEAD (inflight pipeline) | 3 | `extension/src/popup/sync_controller.js:692` |
| Caption queue max | 8 | `extension/src/popup/sync_controller.js:1038` |
| Checkpoint buffer max | 10 | `extension/src/popup/sync_controller.js:698` |
| Translation/TTS memory LRU | 20 entries (was 50) | `extension/src/popup/sync_controller.js:756` |
| segmentLog max | 500 (was 2000) | `extension/src/popup/sync_controller.js:28` |
| TranscriptController `maxSegments` | 50 | `extension/src/popup/transcript_controller.js:207` |
| `MAX_DIFF_LEN` (LCS bound) | 300 | `extension/src/popup/transcript_controller.js:53` |
| `MAX_RECENT_IDS` (repeat signatures) | 200 | `extension/src/popup/transcript_controller.js:35` |
| `MAX_TEXTTRACK_STATES` | 20 | `extension/src/popup/content.js:20` |
| Metrics sample cap | 1 000 | `extension/src/popup/metrics_collector.js:15` |
| IDB name / version | `AakashVaniCache` / 3 | `extension/src/popup/persistent_cache.js:30` |
| IDB stores | `cache_translation`, `cache_tts` | `extension/src/popup/persistent_cache.js:40-41` |

### O.4 Network / backend

| Number | Value | Source |
|---|---|---|
| Translate timeout (offscreen) | 15 s | `extension/src/popup/service_worker.js:104` |
| TTS timeout | 10 s | `extension/src/popup/service_worker.js:128` |
| Streaming TTS timeout | 30 s | `extension/src/popup/service_worker.js:167` |
| ASR request timeout | 20 s | `extension/src/popup/service_worker.js:360` |
| Health check timeout | 3 s | `extension/src/popup/service_worker.js:398` |
| Default engine URL | `http://127.0.0.1:8000` | `extension/src/popup/service_worker.js:10` |
| ASR sample rate | 16 000 Hz | `extension/src/offscreen.js:212` |
| ASR chunk | 2.0 s | `extension/src/offscreen.js:213` |
| ASR silence gate | 0.25 RMS | `extension/src/offscreen.js:214` |
| Piper TTS workers | 1 | `backend/app/services/piper_tts.py:25` |
| Piper max synthesis chars | 1 200 (truncated at word boundary) | `backend/app/services/piper_tts.py:42`, `:150-152` |
| Piper voices available | 4 (`te-IN`, `hi-IN`, `ml-IN`, `mr-IN`) | `backend/app/services/piper_models.py:43-48` |
| Languages advertised | 6 | `README.md:12`, `README.md:79` |

### O.5 Verification numbers (run 2026-11-12)

| Number | Value | Source |
|---|---|---|
| Node suites run | 18 | `ls extension/tests/test_*.js` |
| Green suites (exit 0) | 13 of 18 | run output |
| Assertions passed / failed | 553 / 28 (14 summary-printing suites) | sum of suite summary lines |
| Failing suites (exit 1) | 5: `asr_fallback`, `caption_pipeline`, `persistent_cache`, `word_loss_regression`, `browser_e2e` (last two crash) | run output |
| Adversarial invariants | 103 / 103 | `node extension/tests/test_adversarial.js` |
| Transcript controller | 83 / 83 | `node extension/tests/test_transcript_controller.js` |
| Regression (BUG 1-10) | 27 / 27 | `node extension/tests/test_transcript_regression.js` |
| Recovery latency | 28 / 28 | `node extension/tests/test_recovery_latency.js` |
| Caption pipeline | 47 pass / 16 fail | `node extension/tests/test_caption_pipeline.js` |
| Persistent cache | 20 pass / 11 fail | `node extension/tests/test_persistent_cache.js` |
| Backend `check(` sites (not run) | 37 + 33 + 13 = 83, plus 8 `def test` in `test_piper.py` | `grep -c` over `backend/tests/*.py` |

### O.6 Benchmark run (2026-11-12, simulated constants)

| Trace / strategy | commits | dup | omit | frag | late | p50 (s) |
|---|---:|---:|---:|---:|---:|---:|
| progressive-growth / fixed-current | 3 | 0 | 0 | 1 | 0 | 1.10 |
| sliding-window / fixed-current | 4 | 0 | 0 | 3 | 0 | 2.60 |
| asr-correction / fixed-current | 5 | 2 | 0 | 3 | 1 | 1.10 |
| repeated-speech / fixed-current | 3 | 0 | 0 | 3 | 0 | 0.60 |
| stale-gap-recovery / fixed-current | 3 | 0 | 0 | 1 | 0 | 1.10 |
| flapping-captions / fixed-current | 2 | 0 | 0 | 2 | 0 | 0.60 |
| any trace / phase2-original | 0 | 0 | 5–16 omitted | 0 | 0 | — |

Stability grid (fixed-current, progressive-growth): min 100 ms → p50 0.85 s, min 300 ms →
p50 1.10 s, commit count 3–4 across the grid.
Simulated constants printed by the harness: `translate=350ms tts=250ms (simulated
constants); audio lead=300ms; late discard>3s`.
Source: `node extension/tests/test_benchmarks.js` (2026-11-12); documented equivalents at
`README.md:127-134` and `FINAL_AUDIT_REPORT.md:175-181`.
