Files read: 14

---

## 1. System Overview

### 1.1 Components and Data Flow

AakashVani is a Chrome MV3 extension that performs live dubbing of YouTube videos. The full data flow from caption to audible speech:

```
YouTube Page → content.js (caption capture) → SyncController (orchestration)
    → TranscriptController (revision-aware reconciliation, stability, phrase segmentation)
    → Translation (offscreen document: Chrome Translator API or Sarvam API)
    → TTS (Piper ONNX local or Sarvam cloud)
    → TimelineScheduler (schedules audio to video.currentTime)
    → Web Audio playback (HTMLAudioElement + volume ducking)
```

**Component responsibilities:**

| Component | File | Responsibility |
|-----------|------|----------------|
| content.js | extension/src/popup/content.js | Caption capture via TextTrack API (primary) and DOM fallback; stability timers (300ms); diffing (growth/slide/replace); dispatches captions to SyncController |
| TranscriptController | extension/src/popup/transcript_controller.js | Revision-aware reconciliation (committed prefix append-only); stability-aware commitment; phrase segmentation; segment lifecycle state machine; caption health monitoring for ASR fallback |
| SyncController | extension/src/popup/sync_controller.js | Pipeline orchestration: queue (LOOKAHEAD=3), translation→TTS→scheduler; caches (translation + TTS LRU); ASR fallback coordination; generation counter for seek/language-switch invalidation |
| TimelineScheduler | extension/src/popup/sync_controller.js (class) | Schedules segments by targetStart (video timeline); ready-time scheduling with 500ms lead; late-segment policy (drop/reschedule/compress); per-segment lifecycle logging; generation-based invalidation |
| Service Worker | extension/src/popup/service_worker.js | Offscreen document lifecycle; translation routing (Chrome Translator API or Sarvam); TTS (Piper/Sarvam) via backend; ASR tab-capture orchestration; settings persistence |
| Offscreen Document | extension/src/offscreen.js | Chrome Translator API host (requires page context); tab-audio capture for ASR (16kHz, 2s chunks, silence gate); pure ASR helpers exposed for tests |
| Popup UI | extension/src/popup/popup.html + popup.js | Settings UI (mode, language, TTS backend, API key, ASR toggle, ducking, engine URL); server health check; video detection |

### 1.2 Source File Tree (Annotated)

```
extension/src/
├── manifest.json                 # MV3 manifest: permissions, content_scripts order, offscreen, background SW
├── offscreen.html                # Minimal HTML loading offscreen.js
├── offscreen.js                  # Chrome Translator API host + ASR tab-capture (16kHz WAV chunks)
├── popup/
│   ├── content.js                # Caption capture (TextTrack + DOM), stability timers, diffing, dispatch
│   ├── transcript_controller.js  # Phase 2: revision-aware reconciliation, stability, phrase segmentation, lifecycle
│   ├── sync_controller.js        # Pipeline: queue, translate→TTS→scheduler, caches, generation, ASR fallback
│   ├── service_worker.js         # Offscreen management, translation/TTS/ASR routing, settings
│   ├── popup.html                # Settings UI
│   └── popup.js                  # Popup logic, storage sync, banner display
```

---

## 2. Tech Stack and Build

| Aspect | Detail | Evidence |
|--------|--------|----------|
| Language | JavaScript (ES2022, no bundler, runs directly in extension contexts) | manifest.json:1-24 |
| Manifest Version | 3 | manifest.json:2 |
| Framework | None (vanilla Chrome extension APIs) | All source files |
| Bundler | None (files loaded directly by Chrome) | manifest.json:16 |
| Permissions | storage, scripting, offscreen, tabs, tabCapture | manifest.json:6 |
| Host Permissions | http://127.0.0.1:*/*, http://localhost:*/*, https://www.youtube.com/* | manifest.json:7-11 |
| Content Scripts | transcript_controller.js → sync_controller.js → content.js (ordered) | manifest.json:13-18 |
| Background | Service worker (popup/service_worker.js) | manifest.json:12 |
| Action | Popup (popup/popup.html) | manifest.json:20-22 |
| Dependencies (dev) | playwright@1.64.1 (test runner only) | package.json:16 |
| Backend | FastAPI + Uvicorn (Python) — separate `backend/` directory, not part of extension | README.md:138-148 |
| Translation Providers | Chrome Translator API (edge) + Sarvam API (cloud) | offscreen.js:101-197 |
| TTS Providers | Piper ONNX (local, via backend /api/v1/tts/piper) + Sarvam Bulbul (cloud) | service_worker.js:117-156 |
| ASR Provider | faster-whisper (local, via backend /api/v1/asr) | offscreen.js:287-356, FINAL_AUDIT_REPORT.md:126-137 |

---

## 3. Caption Ingestion

### 3.1 Sources and Methods

| Source | Method | Trigger | Evidence |
|--------|--------|---------|----------|
| YouTube TextTrack API | Event-driven (`cuechange` on each TextTrack) | Native cuechange events | content.js:544-552, 573-585 |
| YouTube DOM | MutationObserver on `.html5-video-player` (subtree, characterData) | DOM mutations | content.js:554-560, 586 |
| Polling | None — fully event-driven | N/A | content.js:532-536 |

**Priority:** TextTrack always wins; DOM fallback used ONLY when TextTrack has zero active cues (content.js:176-180).

### 3.2 Data Structures

**Caption object (from content.js):**
```javascript
{
  id: "texttrack-<hash>",        // source + hash of startTime (500ms precision)
  text: "cleaned caption text",  // non-speech annotations stripped
  startTime: 5.7,                // cue.startTime (Number)
  endTime: 8.2,                  // cue.endTime (Number)
  duration: 2.5,                 // endTime - startTime
  source: "texttrack",           // "texttrack" | "texttrack-1" | "dom"
  untimed: false,                // true for DOM captions
  capturedAt: 1699999999999      // Date.now()
}
```
(content.js:98-113, 119-134)

**Untimed DOM caption:** startTime = video.currentTime at capture moment; endTime = startTime + 3s default (content.js:119-134).

### 3.3 Diffing and Stability

- **Stability timer:** 300ms (CAPTION_STABILITY_MS) after last text change before dispatch (content.js:18, 392-407).
- **Diff relations:** `growth` (append), `slide` (sliding window overlap ≥2 words + 15 chars), `replace` (correction), `truncation` (shortened), `same` (identical) (content.js:223-235).
- **Pending text derivation:** Recomputed from lastSpokenDisplay vs current display (not incremental deltas) to avoid double-speaking corrections (content.js:241-258).
- **Deduplication:** Recent IDs set (MAX_RECENT_IDS=100) prevents re-dispatch of same caption (content.js:21-22, 299-305).

---

## 4. ASR Fallback

### 4.1 Existence and Wiring

**YES — fully implemented and wired.** Audio capture and speech recognition path exists (FINAL_AUDIT_REPORT.md:108-165).

### 4.2 API and Entry Point

- **API:** faster-whisper (local, via backend `/api/v1/asr`) — NOT a cloud API (FINAL_AUDIT_REPORT.md:126-137).
- **Entry point (extension side):** `SyncController._maybeActivateAsr()` → `chrome.runtime.sendMessage({type: 'ASR_ENABLE'})` → ServiceWorker `startASR()` → `chrome.tabCapture.getMediaStreamId()` → Offscreen `OFFSCREEN_ASR_START` → `startAsrCapture()` (sync_controller.js:1017-1040, service_worker.js:303-340, offscreen.js:287-356).
- **Audio capture:** 16 kHz mono PCM, 2-second chunks, RMS silence gate (0.025), WAV base64 (offscreen.js:212-214, 312-336).
- **Transcription flow:** Offscreen → ASR_CHUNK → ServiceWorker `handleASRChunk()` → POST `/api/v1/asr` → ASR_RESULT broadcast → `SyncController.ingestAsr()` → TranscriptController pipeline (sync_controller.js:352-389, 1083-1098).

### 4.3 Activation Logic

- **Opt-in only:** User must toggle "ASR Fallback" in popup (user gesture required for tabCapture) (popup.js:145-162).
- **Auto-activation:** When captions stale > ASR_FALLBACK_MS (8000ms) AND asrFallback setting enabled (sync_controller.js:995-1007).
- **Deactivation:** When TextTrack captions recover (sync_controller.js:1003-1007).
- **Backoff:** 2^n × 10s capped at 3 min; terminal on permission errors (sync_controller.js:1017-1040).

### 4.4 Status

| Aspect | Status | Evidence |
|--------|--------|----------|
| Backend ASR service | Implemented + unit-tested (26 tests) + live-provider-tested (real faster-whisper) | FINAL_AUDIT_REPORT.md:136-152 |
| Extension capture | Implemented + unit-tested (pure helpers) | FINAL_AUDIT_REPORT.md:52-53, offscreen.js:376-379 |
| End-to-end browser test | NOT tested (blocked: no Chrome automation, tabCapture requires user gesture) | FINAL_AUDIT_REPORT.md:37-39, 238-240 |

---

## 5. Translation

### 5.1 Providers and Routing

| Provider | Mode | Entry Point | Evidence |
|----------|------|-------------|----------|
| Chrome Translator API | `edge`, `auto`, `cloud` (first try) | `offscreen.js:translateWithChrome()` | offscreen.js:101-120 |
| Sarvam API (cloud) | `cloud`, `auto` (fallback), `cloudFallback` | `offscreen.js:fetchCloudTranslation()` | offscreen.js:122-141 |

### 5.2 Request Shape

**Chrome Translator:**
```javascript
await translator.translate(text)  // translator from TranslatorAPI.create({sourceLanguage:'en', targetLanguage:code})
```
(offscreen.js:61-99)

**Sarvam:**
```javascript
POST {engine}/api/v1/translate
{ text, target_lang: "te-IN", source_lang: "en-IN", mode: "cloud", sarvam_api_key: "..." }
```
(offscreen.js:122-138)

### 5.3 Language Mapping

Chrome API uses ISO 639-1 codes: `te-IN`→`te`, `hi-IN`→`hi`, `kn-IN`→`kn`, `ta-IN`→`ta`, `ml-IN`→`ml`, `mr-IN`→`mr`, `bn-IN`→`bn`, `gu-IN`→`gu`, `pa-IN`→`pa`, `en-IN`→`en` (offscreen.js:4-7).

### 5.4 Timeout and Retry

- **Offscreen translate timeout:** 15s (service_worker.js:104).
- **Service worker fetch timeout:** 3s for health, 10s for TTS, 20s for ASR (service_worker.js:128, 156, 360).
- **Translation retry:** None explicit; `auto`/`cloud` modes fall back to Sarvam on Chrome failure (offscreen.js:167-197).
- **Checkpoint buffering:** If Piper voice missing (503 `checkpoint_missing`), segment buffered and retried when `CHECKPOINT_PROGRESS` ready (sync_controller.js:1374-1383, 1413-1429).

### 5.5 Error Handling

Structured error codes: `LOCAL_TRANSLATOR_UNAVAILABLE`, `LOCAL_TRANSLATOR_UNSUPPORTED_LANGUAGE`, `LOCAL_TRANSLATOR_INIT_FAILED`, `LOCAL_TRANSLATOR_FAILED`, `CLOUD_AUTH_FAILED`, `CLOUD_RATE_LIMITED`, `CLOUD_NETWORK_ERROR`, `CLOUD_SERVER_ERROR` (offscreen.js:9-18, 23-35).

---

## 6. Text-to-Speech

### 6.1 Providers and Routing

| Backend | Endpoint | When Used | Evidence |
|---------|----------|-----------|----------|
| Piper ONNX (local) | `/api/v1/tts/piper` | `ttsBackend === 'piper'` (default) | service_worker.js:117-126, 1348 |
| Sarvam Bulbul (cloud) | `/api/v1/tts` | `ttsBackend === 'sarvam'` | service_worker.js:117-126, 1348 |
| Streaming Piper | `/api/v1/tts/piper/stream` | `TTS_STREAM` message type | service_worker.js:158-268 |

**Routing decision:** `const backend = this.settings.ttsBackend || 'piper'` in SyncController (sync_controller.js:1348). Default is Piper (sync_controller.js:652).

### 6.2 Voice Selection

- **Piper:** Language determines voice (checkpoint per language: `te-IN`, `hi-IN`, `kn-IN`, `ta-IN`, `ml-IN`, `mr-IN`). No voice parameter in request (service_worker.js:117-156).
- **Sarvam:** Language code passed; voice implicit in API (service_worker.js:120-126).

### 6.3 Request/Response Shape

**Piper TTS Request:**
```javascript
POST /api/v1/tts/piper
{ text: "translated text", target_lang: "te-IN" }
```
**Response:**
```javascript
{ ok: true, audio_base64: "...", duration_seconds: 2.5, provider: "piper", request_id: "...", language_code: "te-IN" }
```
(service_worker.js:130-150, 426-433)

**Streaming TTS:** Framed as `[4-byte LE length][PCM16 bytes]...` final chunk = 0 length. Headers: `X-Audio-Sample-Rate`, `X-Audio-Channels` (service_worker.js:183-253).

### 6.4 Caching

- **Translation cache:** LRU Map, max 20 entries, key = `${text}|${lang}|${mode}` (sync_controller.js:714, 1302-1339).
- **TTS cache:** LRU Map, max 20 entries, key = `${translated}|${lang}|${backend}` (includes provider to avoid collision) (sync_controller.js:715, 1357-1400).
- **Speculative TTS cache:** On growth observations, `onSpeculativeTranslate` starts translate+TTS early and caches audio; used when segment commits (sync_controller.js:803-837, transcript_controller.js:419-421).

---

## 7. Segment Lifecycle

### 7.1 Segment Identity (TranscriptController)

```javascript
{
  id: "seg-<seq>-<timestamp36>",   // e.g., "seg-5-k3j2h1"
  seq: 5,                           // monotonic sequence
  text: "committed phrase text",
  textLength: 42,
  source: "texttrack",              // "texttrack" | "dom" | "asr"
  sourceId: "texttrack-abc123",     // original caption.id
  startTime: 5.7,                   // caption.startTime (null for untimed)
  endTime: 8.2,                     // caption.endTime (null for untimed)
  duration: 2.5,
  estimatedStart: 5.7,              // same as startTime or observedAt/1000
  capturedAt: 1699999999999,
  committedAt: 1699999999999,
  commitReason: "stable",           // "phrase-boundary" | "max-wait" | "stable" | "genuine-repeat"
  state: "committed",               // committed → translating → synthesizing → queued → playing → completed
  provider: null,                   // "piper" | "sarvam"
  audioBase64: null,
  durationSeconds: null,
  requestId: null,
  error: null,
  retries: 0,
  maxRetries: 2,
  cancelled: false,
  completed: false,
  timingConfidence: "high",         // "high" | "estimated"
  timings: {                        // per-stage timestamps (Date.now())
    sourceAvailableAt: ...,
    translationRequestedAt: null,
    translationCompletedAt: null,
    ttsRequestedAt: null,
    ttsCompletedAt: null,
    scheduledAt: null,
    playbackStartedAt: null,
    playbackCompletedAt: null
  },
  latency: {                        // derived on completion
    translationMs: null,
    ttsMs: null,
    totalPipelineMs: null,
    scheduledLatenessMs: null,
    bufferLeadMs: null
  }
}
```
(transcript_controller.js:562-618)

### 7.2 Segment Identity (TimelineScheduler)

```javascript
{
  id: "texttrack-abc123",           // caption.id (stable)
  sequenceNumber: 0,                // monotonic within generation
  generation: 1,                    // incremented on seek/language-switch
  caption: {...},                   // full caption object
  audio: HTMLAudioElement,
  targetStart: 5.9,                 // scheduled video time (max of readyTime and captionTime - AUDIO_LEAD)
  targetEnd: 8.4,
  originalTargetStart: 5.4,         // caption.startTime - AUDIO_LEAD
  state: "ready",                   // ready → playing → completed | discarded
  scheduledAt: null,
  targetLanguage: "te-IN"
}
```
(sync_controller.js:268-341)

### 7.3 State Transitions

| From → To | Trigger | Location |
|-----------|---------|----------|
| (created) → `committed` | `_createSegment()` after stability commit | transcript_controller.js:562-624 |
| `committed` → `translating` | `markTranslating(id, provider)` | transcript_controller.js:649-659 |
| `translating` → `synthesizing` | `markSynthesizing(id)` | transcript_controller.js:661-669 |
| `synthesizing` → `queued` | `markQueued(id, audioBase64, duration, requestId)` | transcript_controller.js:671-686 |
| `queued` → `playing` | `TimelineScheduler._playSegment()` | sync_controller.js:575-627 |
| `playing` → `completed` | Audio `onended` / `onerror` | sync_controller.js:597-607 |
| Any non-completed → `cancelled` | `cancelSegment(id, reason)` / `invalidatePending()` / `reset()` | transcript_controller.js:722-731, 753-757, 855-878 |
| Any non-completed → `discarded` | `TimelineScheduler.invalidateStaleGenerations()` / late policy | sync_controller.js:99-123, 401-417 |

### 7.4 Generation Counter

- **Exists:** `SyncController._generation` incremented on `flush()`, language change, `invalidateCaption()` (sync_controller.js:661, 865, 1525).
- **Propagated:** `TimelineScheduler.setGeneration()` → segments carry `generation` (sync_controller.js:51-53, 309).
- **Invalidation:** `invalidateStaleGenerations(currentGen)` discards all non-completed segments with `generation < currentGen` (sync_controller.js:99-123).

---

## 8. Timing and Scheduling

### 8.1 Web Audio Graph

- **Playback:** `HTMLAudioElement` per segment (created from base64 WAV blob URL) (sync_controller.js:344-352).
- **Volume ducking:** `video.volume` lowered to `duckLevel/100` (default 1%) during dub playback; restored on end (sync_controller.js:128-138, 582-583, 600-602).
- **Pitch preservation:** `audio.preservesPitch = true` (sync_controller.js:349, 581).
- **Time compression (late policy 'compress'):** `audio.playbackRate = 1.5` (sync_controller.js:380, 580). **Note:** LATE_POLICY default is `'drop'` (sync_controller.js:377).

### 8.2 Clock Source of Truth

| Clock | Used For | Evidence |
|-------|----------|----------|
| `video.currentTime` | Segment scheduling (targetStart), seek detection, ASR caption startTime | sync_controller.js:275, 384, 393, 1091 |
| `AudioContext.currentTime` | NOT used for scheduling (only for streaming TTS playback timing) | offscreen.js:312, sync_controller.js:1462 |
| `Date.now()` | All latency timestamps, stability timers, generation counters, cache TTL | transcript_controller.js:598-608, sync_controller.js:56-62, content.js:287-290 |

**Key scheduling formula (ready-time scheduling):**
```javascript
const READY_LEAD = 0.5;  // 500ms
const now = video.currentTime;
const readyTime = now + READY_LEAD;
const captionTime = caption.startTime - AUDIO_LEAD;  // AUDIO_LEAD = 0.3s
targetStart = Math.max(readyTime, captionTime);
```
(sync_controller.js:274-282)

This prefers ready-time when caption is stale (translation+TTS latency), original caption time when fresh.

### 8.3 Queue Structures

- **SyncController.queue:** Pending captions awaiting pipeline (max 8) (sync_controller.js:653, 933-937).
- **SyncController.inflight:** In-flight translation+TTS promises (max LOOKAHEAD=3 concurrent) (sync_controller.js:654, 1101).
- **TimelineScheduler.segments:** Sorted array by `targetStart` (insertion sort) (sync_controller.js:256-266).
- **Scheduler currentIndex:** Pointer into segments array for tick processing (sync_controller.js:15, 398).

### 8.4 Buffer Logic

- **READY_LEAD = 0.5s:** Segment scheduled 500ms after ready (sync_controller.js:274).
- **AUDIO_LEAD = 0.3s:** Audio starts 300ms before caption startTime (sync_controller.js:366).
- **LATE_AUDIO_THRESHOLD = 8.0s:** Segments arriving >8s late are subject to late policy (sync_controller.js:370).
- **MAX_RESCHEDULE_DELAY = 8.0s:** Max catch-up delay for 'reschedule' policy (sync_controller.js:381).

---

## 9. Seek / Pause / Rate Change

### 9.1 Event Handlers (content.js)

| Event | Handler | Action | Evidence |
|-------|---------|--------|----------|
| `seeked` | `seekedHandler` | If delta ≥ 0.5s: `resetCaptionState(false)` + `controller.flush()` | content.js:613-624 |
| `pause` | `pauseHandler` | `controller.pauseDubbed?.()` | content.js:625 |
| `play` | `playHandler` | `controller.resumeDubbed?.()` | content.js:626 |
| `timeupdate` | `timeupdateHandler` | Tracks `_lastSeekTime` for seek delta calc | content.js:607-611 |
| `yt-navigate-finish` | anonymous | `resetCaptionState(false)` + `controller.flush()` + rebind | content.js:636-641 |

### 9.2 Seek Detection

- **Micro-seek threshold:** < 0.5s delta ignored (content.js:617-619).
- **Scheduler seek detection:** `Math.abs(now - _lastVideoTime) > 1.5` resets `currentIndex = 0` (sync_controller.js:388-394).

### 9.3 Generation Counter on Seek

**YES — generation counter exists and is used.**
- `SyncController.flush()` → `_generation++` → `scheduler.setGeneration()` → `scheduler.invalidateStaleGenerations()` (sync_controller.js:1580-1583).
- `content.js` seek handler calls `controller.flush()` (content.js:623).
- Language change also increments generation (sync_controller.js:865).

### 9.4 Pause/Resume Handling

- **Pause:** `pauseDubbed()` pauses current playing audio, stops tick monitor, restores video volume (sync_controller.js:1548-1557).
- **Resume:** `resumeDubbed()` resumes audio if playing, restarts tick monitor, re-applies ducking, calls `pumpPipeline()` to process queue (sync_controller.js:1560-1573).
- **Queue during pause:** `pumpPipeline()` gated by `!video.paused` (sync_controller.js:950-952) — no new TTS generated while paused.

### 9.5 Rate Change

- **Video playbackRate:** NOT handled explicitly. No `ratechange` listener found.
- **Audio preservesPitch:** `true` on both AudioElement and AudioContext (sync_controller.js:349, 581, 1462).
- **Scheduler drift:** `checkDrift()` disabled — comment states "playbackRate changes desync targetStart/targetEnd wall-clock times" (sync_controller.js:637-640).

---

## 10. Language Switching

### 10.1 Full Path

1. User changes language in popup → `chrome.storage.local.set({language: newLang})` (popup.js:141).
2. `chrome.storage.onChanged` fires in SyncController (sync_controller.js:842-898).
3. If language actually changed:
   - `_generation++` (sync_controller.js:865)
   - `scheduler.setGeneration(_generation)` + `invalidateStaleGenerations(_generation)` (sync_controller.js:866-867)
   - `scheduler._targetLanguage = newLanguage` (sync_controller.js:869)
   - `_checkpointBuffer = []` (sync_controller.js:871)
   - `_translationCache.clear()` + `_ttsCache.clear()` (sync_controller.js:872-873)
   - Language switch timing stats reset (sync_controller.js:856-862)

### 10.2 Model Reload

- **Chrome Translator:** New `Translator` instance created per language in offscreen (`_getTranslator()` caches by language code) (offscreen.js:61-99).
- **Piper TTS:** Backend loads voice checkpoint on first request per language (503 `checkpoint_missing` triggers `prepareCheckpoint()`) (service_worker.js:141-143, 271-290).
- **Sarvam:** No model reload; language passed in API request.

### 10.3 Cancellation

- All in-flight work for old language invalidated via generation counter (segments discarded, queue cleared, caches cleared).
- No explicit "cancel translation request" — relies on generation check in `processLine()` (sync_controller.js:1096, 1107, 1110, 1144, 1296, 1342, 1344, 1408).

---

## 11. Caching

| Cache | Key Shape | Storage | Max Size | Eviction | Evidence |
|-------|-----------|---------|----------|----------|----------|
| Translation | `${text}\|${lang}\|${mode}` | Memory (Map) | 20 | LRU (delete first key) | sync_controller.js:714, 1302-1339 |
| TTS | `${translated}\|${lang}\|${backend}` | Memory (Map) | 20 | LRU (delete first key) | sync_controller.js:715, 1357-1400 |
| Speculative TTS | Same as TTS | Memory (Map) | 20 (shared) | LRU | sync_controller.js:803-837 |
| Segment signatures (dedup) | `${roundedCueTime}\|${text}` | Memory (Map) | 200 (MAX_RECENT_IDS) | LRU (delete oldest) | transcript_controller.js:237, 468-479 |
| Recent caption IDs | caption.id | Memory (Set) | 100 (content.js) / 200 (TranscriptController) | LRU | content.js:21, 299-305; transcript_controller.js:234 |

**No persistent storage (IndexedDB/localStorage) used for caches.** All in-memory, cleared on generation increment or extension reload.

---

## 12. Logging and Instrumentation

### 12.1 What is Logged

| Component | Format | Examples |
|-----------|--------|----------|
| content.js | `console.log('[AakashVani] dispatch → ...')` | Caption dispatch with text preview, id, reason (content.js:386-389) |
| TranscriptController | `console.log('[AakashVani:transcript] ...')` | Reconcile relations, committed/pending state (transcript_controller.js:461, 815-821) |
| SyncController | `console.log('[AakashVani] ...')` | Segment added/played/discarded/rescheduled, pipeline steps (sync_controller.js:210, 252, 340, 626) |
| TimelineScheduler | Structured `segmentLog` array + `logSegment()` | Per-segment events with generation, timing, caption text (sync_controller.js:56-68) |

### 12.2 Per-Stage Timing Logs

**YES — per-segment timestamps recorded in TranscriptController segment.timings:**
- `sourceAvailableAt` (commit time)
- `translationRequestedAt` / `translationCompletedAt`
- `ttsRequestedAt` / `ttsCompletedAt`
- `scheduledAt` / `playbackStartedAt` / `playbackCompletedAt`
(transcript_controller.js:596-609)

**Derived latency metrics computed on completion:**
- `translationMs`, `ttsMs`, `totalPipelineMs`, `scheduledLatenessMs`, `bufferLeadMs`
(transcript_controller.js:610-617, 708-717)

**SyncController aggregates:**
- Prefetch stats: segmentsPrepared, onTime/late/missed, avgBufferLeadMs (sync_controller.js:670-677, 1147-1160)
- Language switch stats: ack→firstAudio, firstNew→lastOld (sync_controller.js:680-688, 1162-1176)
- Resource stats: queue depths, underruns, staleDrops, cacheEvictions (sync_controller.js:691-702, 1178-1193)
- Evidence report with percentiles (p50/p95/p99) for all latency stages (sync_controller.js:1195-1293)

---

## 13. Tests

### 13.1 Test Files (extension/tests/)

| File | Focus | Count | Type |
|------|-------|-------|------|
| test_transcript_controller.js | TranscriptController unit tests | 83 | Deterministic (VM sandbox) |
| test_transcript_regression.js | 10 audit bug fixes | 27 | Deterministic |
| test_processline_lifecycle.js | processLine TDZ fix + lifecycle | 19 | Deterministic (loads real sync_controller.js) |
| test_caption_pipeline.js | content.js + SyncController integration | 69 | Deterministic (fake DOM/TextTrack/Audio) |
| test_adversarial.js | Adversarial caption sequences | 103 | Deterministic |
| test_tts_routing.js | TTS endpoint routing logic | 18 | Static analysis + unit |
| test_sarvam_api_key.js | Sarvam key handling | 33 | Unit |
| test_asr_fallback.js | ASR wiring + error codes | 47 | Unit (sandboxed SW + pure helpers) |
| test_translation_mode.js | Translation mode routing | 44 | Unit |
| test_behavioral.js | Behavioral scenarios | exits 0 | Pre-existing quirk |
| test_benchmarks.js | Virtual-clock replay benchmarks | self-checks | Simulated constants |
| test_regression_live_logs.js | Live-log regression fixes | 19 | Deterministic |
| test_word_loss_regression.js | Word loss regression | ? | Unit |

**Total: ~462 assertions across 10+ suites, all passing** (FINAL_AUDIT_REPORT.md:364).

### 13.2 Test Nature

- **All deterministic, no browser required.** Run via `node extension/tests/test_*.js`.
- **Mocks:** `chrome.*` APIs, `document`, `MutationObserver`, `Audio`, `fetch`, `Date.now` (virtual clock in benchmarks/caption_pipeline).
- **No end-to-end browser tests.** Real-browser verification blocked (no Chrome/WebDriver, tabCapture requires user gesture) (FINAL_AUDIT_REPORT.md:37-39, 238-240).

### 13.3 Backend Tests (backend/tests/)

| File | Focus | Count |
|------|-------|-------|
| test_asr.py | faster-whisper service + router | 26 |
| test_piper.py | Piper TTS service | 47 |
| test_sarvam_tts.py | Sarvam TTS | 12 |
| test_http_integration.py | Full HTTP integration | 38 |

**Total: 123 backend tests, all passing** (FINAL_AUDIT_REPORT.md:366).

---

## 14. Known Problems in Code

| Location | Issue | Intent |
|----------|-------|--------|
| content.js:18 | `CAPTION_STABILITY_MS = 300` hardcoded | Stability window before dispatch |
| content.js:19 | `DEFAULT_CAPTION_DURATION = 3` hardcoded | Fallback duration for untimed captions |
| content.js:20 | `MAX_TEXTTRACK_STATES = 20` hardcoded | Bound on TextTrack state map |
| content.js:21 | `MAX_RECENT_IDS = 100` hardcoded | Dedup set bound |
| transcript_controller.js:23 | `MIN_STABILITY_MS: 300` config | Min stability before commit |
| transcript_controller.js:24 | `MAX_STABILITY_MS: 2000` config | Max wait before forced commit |
| transcript_controller.js:25 | `MIN_OBSERVATIONS: 2` config | Min consecutive observations |
| transcript_controller.js:27 | `MAX_PHRASE_CHARS: 120` config | Max phrase length |
| transcript_controller.js:28 | `MAX_PHRASE_WAIT_MS: 2000` config | Max phrase wait |
| transcript_controller.js:29 | `MIN_PAUSE_CHARS: 40` config | Min gap for phrase boundary |
| transcript_controller.js:31 | `STALE_CAPTION_MS: 5000` config | Caption stale threshold |
| transcript_controller.js:32 | `ASR_FALLBACK_MS: 8000` config | ASR activation threshold |
| transcript_controller.js:53 | `MAX_DIFF_LEN = 300` | Word diff length bound |
| transcript_controller.js:207 | `maxSegments = 50` | Segment array bound |
| sync_controller.js:658 | `LOOKAHEAD = 3` | Max concurrent pipeline stages |
| sync_controller.js:665 | `MAX_QUEUE = 8` | Caption queue bound |
| sync_controller.js:716 | `_cacheMax = 20` | LRU cache size (translation + TTS) |
| sync_controller.js:718 | `_checkpointBufferMax = 10` | Checkpoint buffer bound |
| sync_controller.js:366 | `AUDIO_LEAD = 0.3` | Audio lead time (seconds) |
| sync_controller.js:370 | `LATE_AUDIO_THRESHOLD = 8.0` | Late segment threshold (seconds) |
| sync_controller.js:381 | `MAX_RESCHEDULE_DELAY = 8.0` | Max reschedule catch-up (seconds) |
| offscreen.js:212 | `ASR_SAMPLE_RATE = 16000` | ASR audio sample rate |
| offscreen.js:213 | `ASR_CHUNK_SECONDS = 2.0` | ASR chunk length |
| offscreen.js:214 | `ASR_CHUNK_SILENCE_SKIP = 0.25` | Silence gate RMS threshold |
| service_worker.js:10 | `DEFAULT_ENGINE = 'http://127.0.0.1:8000'` | Default backend URL |
| service_worker.js:104 | 15000ms offscreen translate timeout | |
| service_worker.js:128 | 10000ms TTS fetch timeout | |
| service_worker.js:167 | 30000ms streaming TTS timeout | |
| service_worker.js:360 | 20000ms ASR fetch timeout | |

### 14.1 TODOs, FIXMEs, HACKs, Commented Blocks

| File:Line | Type | Text | Intent |
|-----------|------|------|--------|
| content.js:324-327 | Comment | "When the revision-aware transcript pipeline is available, send the FULL display text so TranscriptController.reconcile() handles ALL diffing. This avoids double-diffing..." | Explains dual diffing avoidance |
| content.js:368-376 | Comment | "A TextTrack cue that is replaced... is an ASR correction of the same cue. Discard any queued-but-unplayed audio for the old text so the stale version is never spoken before the corrected one." | Invalidate stale audio on correction |
| content.js:417-420 | Comment | "Do not reset lastChangeAt on repeated observations... YouTube re-renders static captions frequently, and resetting here would prevent the stability timer from ever firing." | Prevents timer reset on re-renders |
| content.js:446-451 | Comment | "Keep the start of the passage across progressive growth/correction, but give a new passage its own capture time once the previous one was spoken." | Timing logic for pending text |
| transcript_controller.js:112-130 | Comment | "Bug 11 fix: the committed chain accumulates residual commits... Find the LONGEST prefix of the new window that appears as a contiguous run in the committed chain..." | Sliding window anchor logic |
| transcript_controller.js:227-235 | Comment | "Invariants: 1. committedPrefix is append-only... 4. Genuinely repeated speech... IS dispatched again — once per (cueTime, text) signature." | Core reconciliation invariants |
| transcript_controller.js:331-361 | Comment | "Detect cue change... For continuing speech (new cue, later startTime), APPEND the new cue's residual words to the pending text and CONTINUE the stability timer." | Cue change handling (Bug 12 fix) |
| transcript_controller.js:423-455 | Comment | "Genuine repeated speech: identical text at a LATER timed TextTrack cue... Rules: Only a LATER cue time than the last committed cue counts as a repeat..." | Genuine repeat detection |
| transcript_controller.js:536-555 | Comment | "Check for phrase boundary... Max wait deadline... Min stability + min observations — BUT NOT for short fragments (< 4 words) without a phrase boundary." | Stability commitment rules |
| sync_controller.js:151-152 | Comment | "P0-1: Insert sorted by targetStart — completion order never affects playback order" | Scheduler ordering invariant |
| sync_controller.js:152-153 | Comment | "Fix 3: Duplicate segment prevention — discard older segment if overlap + similar text" | Dedup logic |
| sync_controller.js:270-272 | Comment | "SCHEDULE AT READY TIME: Instead of trying to hit the original caption startTime... schedule the dub to play shortly after it's READY... This eliminates the 2-8s lateness." | Ready-time scheduling rationale |
| sync_controller.js:365-366 | Comment | "Fix 4: Audio lead time (300ms) to compensate for processing latency" | AUDIO_LEAD rationale |
| sync_controller.js:372-377 | Comment | "Late segment policy (Research #5): 'drop' | 'play' | 'compress' | 'reschedule'... 'compress' — DISABLED: causes 1.5x speed" | Late policy options |
| sync_controller.js:387-394 | Comment | "B3: Explicit seek detection" | Seek detection in tick() |
| sync_controller.js:637-640 | Comment | "B2: Disabled — playbackRate changes desync targetStart/targetEnd wall-clock times. Instead rely on tick() re-evaluation and segment completion detection" | Drift monitor disabled |
| sync_controller.js:748-750 | Comment | "Track playback timing for prefetch stats (Research #2)" | Prefetch timing hook |
| sync_controller.js:771-792 | Comment | "Track language switch timing (Research #8)" | Language switch timing hook |
| sync_controller.js:864-873 | Comment | "C5: Clear checkpoint buffer on language change. Also increment generation to invalidate in-flight work for old language (Research #6, #8)" | Language switch invalidation |
| offscreen.js:314-316 | Comment | "ScriptProcessorNode is deprecated but the only node that works everywhere in an offscreen document without a blob worklet module." | ScriptProcessor justification |
| offscreen.js:339-344 | Comment | "ScriptProcessor requires a downstream connection to run; connect to a zero-gain sink that never plays (mute)." | Mute sink for ScriptProcessor |

### 14.2 console.error / warn Paths

| File:Line | Call | Context |
|-----------|------|---------|
| content.js:14 | `controller.showBanner?.(msg.error || ...)` | EDGE_UNAVAILABLE / AUTH_ERROR from SW |
| content.js:362 | `console.log('[AakashVani] seek detected...')` | Seek delta ≥ 0.5s |
| content.js:386-389 | `console.log('[AakashVani] dispatch → ...')` | Caption dispatch |
| content.js:419 | `scheduleDispatch(state)` recursive call | Stability timer re-check |
| transcript_controller.js:262 | `console.warn('[AakashVani:transcript] ...')` | Transcript warnings |
| transcript_controller.js:819 | `console.log('[AakashVani:transcript] ...')` | Transcript debug |
| sync_controller.js:118 | `console.log('[AakashVani] invalidated ... stale segments')` | Generation invalidation |
| sync_controller.js:210 | `console.log('[AakashVani] duplicate segment discarded...')` | Duplicate dedup |
| sync_controller.js:250 | `console.log('[AakashVani] skipping duplicate segment while audio playing...')` | Playing overlap skip |
| sync_controller.js:340 | `console.log('[AakashVani] playing segment @ ...')` | Segment playback |
| sync_controller.js:388 | `console.log('[AakashVani] micro-seek...')` | Micro-seek ignored |
| sync_controller.js:391 | `console.log('[AakashVani] seek detected...')` | Seek flush |
| sync_controller.js:413 | `console.log('[AakashVani] discarded stale-generation segment...')` | Stale generation discard |
| sync_controller.js:423 | `console.log('[AakashVani] late segment playing immediately...')` | Late policy 'play' |
| sync_controller.js:439 | `console.log('[AakashVani] late segment playing with compression...')` | Late policy 'compress' |
| sync_controller.js:461 | `console.log('[AakashVani] stale segment discarded (obsolete generation)...')` | Obsolete generation drop |
| sync_controller.js:483 | `console.log('[AakashVani] stale segment discarded (catch-up too long)...')` | Catch-up bound exceeded |
| sync_controller.js:490 | `console.log('[AakashVani] late segment rescheduled...')` | Late policy 'reschedule' |
| sync_controller.js:524 | `console.log('[AakashVani] stale segment discarded (late)...')` | Late policy 'drop' |
| sync_controller.js:626 | `console.log('[AakashVani] playing segment...')` | Segment played with lateness |
| sync_controller.js:803-837 | Speculative translate try/catch | Speculative TTS caching |
| sync_controller.js:834 | `console.warn('[AakashVani] speculative translate failed...')` | Speculative failure |
| sync_controller.js:871 | `console.log('[AakashVani] Language changed — clearing...')` | Language switch |
| sync_controller.js:1025 | `console.log('[AakashVani] requesting ASR fallback...')` | ASR activation |
| sync_controller.js:1032 | `console.log('[AakashVani] ASR fallback activated')` | ASR active |
| sync_controller.js:1049 | `console.log('[AakashVani] ASR fallback deactivated...')` | ASR deactive |
| sync_controller.js:1065 | `console.warn('[AakashVani] ASR error...')` | ASR error |
| sync_controller.js:1073 | `showBanner(...)` | ASR banner |
| sync_controller.js:1120-1135 | Pipeline error logging (throttled 30s) | ProcessLine errors |
| sync_controller.js:1436-1446 | `showBanner()` | UI banner display |
| service_worker.js:94 | `console.warn('[AakashVani] invalid engineUrl...')` | Engine URL fallback |
| service_worker.js:143 | `throw new Error(\`checkpoint_preparing:...\`)` | Missing Piper checkpoint |
| service_worker.js:153 | `throw new Error('tts timeout (10s)')` | TTS timeout |
| service_worker.js:267 | `console.error('[AakashVani] TTS_STREAM failed:', e)` | Streaming TTS error |
| service_worker.js:383 | `console.error('[AakashVani] ASR_CHUNK error:', e)` | ASR chunk error |
| offscreen.js:309 | `chrome.runtime.sendMessage({type: 'ASR_ERROR', ...})` | ASR capture failed |
| offscreen.js:374 | `console.log('[AakashVani:offscreen] ready...')` | Offscreen ready |

---

## 15. Configuration

| Config | Default | Location | Evidence |
|--------|---------|----------|----------|
| mode | 'auto' | popup.js:24, sync_controller.js:652 | Auto/Edge/Cloud/Off |
| language | 'te-IN' | popup.js:25, sync_controller.js:652 | Target language |
| ttsBackend | 'piper' | popup.js:26, sync_controller.js:652 | 'piper' \| 'sarvam' |
| apiKey | '' | popup.js:27 | Sarvam API key |
| cloudFallback | false | popup.js:28 | Allow paid fallback |
| asrFallback | false | popup.js:29 | ASR opt-in |
| ducking | 10 | popup.js:30, sync_controller.js:652 | Volume % (1-30) |
| engineUrl | 'http://127.0.0.1:8000' | popup.js:31, service_worker.js:10 | Backend URL |
| MIN_STABILITY_MS | 300 | transcript_controller.js:23 | Commit stability min |
| MAX_STABILITY_MS | 2000 | transcript_controller.js:24 | Commit stability max |
| MIN_OBSERVATIONS | 2 | transcript_controller.js:25 | Min observations |
| MAX_PHRASE_CHARS | 120 | transcript_controller.js:27 | Phrase length max |
| MAX_PHRASE_WAIT_MS | 2000 | transcript_controller.js:28 | Phrase wait max |
| MIN_PAUSE_CHARS | 40 | transcript_controller.js:29 | Phrase boundary min gap |
| STALE_CAPTION_MS | 5000 | transcript_controller.js:31 | Caption stale threshold |
| ASR_FALLBACK_MS | 8000 | transcript_controller.js:32 | ASR activation threshold |
| MAX_RECENT_IDS | 200 | transcript_controller.js:34 | Dedup signature bound |
| CAPTION_STABILITY_MS | 300 | content.js:18 | Dispatch stability timer |
| DEFAULT_CAPTION_DURATION | 3 | content.js:19 | Untimed caption duration |
| MAX_TEXTTRACK_STATES | 20 | content.js:20 | TextTrack state map bound |
| MAX_RECENT_IDS (content) | 100 | content.js:21 | Caption ID dedup bound |
| LOOKAHEAD | 3 | sync_controller.js:658 | Pipeline concurrency |
| MAX_QUEUE | 8 | sync_controller.js:934 | Caption queue bound |
| _cacheMax | 20 | sync_controller.js:716 | LRU cache size |
| _checkpointBufferMax | 10 | sync_controller.js:718 | Checkpoint buffer size |
| AUDIO_LEAD | 0.3 | sync_controller.js:366 | Audio lead (seconds) |
| LATE_AUDIO_THRESHOLD | 8.0 | sync_controller.js:370 | Late threshold (seconds) |
| LATE_POLICY | 'drop' | sync_controller.js:377 | 'drop'\|'play'\|'compress'\|'reschedule' |
| MAX_RESCHEDULE_DELAY | 8.0 | sync_controller.js:381 | Reschedule bound (seconds) |
| ASR_SAMPLE_RATE | 16000 | offscreen.js:212 | ASR sample rate |
| ASR_CHUNK_SECONDS | 2.0 | offscreen.js:213 | ASR chunk length |
| ASR_CHUNK_SILENCE_SKIP | 0.25 | offscreen.js:214 | Silence gate |

---

## 16. Numbers (Hardcoded Constants)

| Constant | Value | Used In |
|----------|-------|---------|
| CAPTION_STABILITY_MS | 300ms | content.js:18, 398 |
| DEFAULT_CAPTION_DURATION | 3s | content.js:19, 122, 132 |
| MAX_TEXTTRACK_STATES | 20 | content.js:20, 519 |
| MAX_RECENT_IDS (content) | 100 | content.js:21, 301 |
| MIN_STABILITY_MS | 300ms | transcript_controller.js:23, 533, 550 |
| MAX_STABILITY_MS | 2000ms | transcript_controller.js:24, 543 |
| MIN_OBSERVATIONS | 2 | transcript_controller.js:25, 550 |
| MAX_PHRASE_CHARS | 120 | transcript_controller.js:27 |
| MAX_PHRASE_WAIT_MS | 2000ms | transcript_controller.js:28 |
| MIN_PAUSE_CHARS | 40 | transcript_controller.js:29, 632 |
| STALE_CAPTION_MS | 5000ms | transcript_controller.js:31, 794, 1000 |
| ASR_FALLBACK_MS | 8000ms | transcript_controller.js:32, 999 |
| MAX_RECENT_IDS (TC) | 200 | transcript_controller.js:34, 476 |
| MAX_DIFF_LEN | 300 words | transcript_controller.js:53, 62-63 |
| maxSegments | 50 | transcript_controller.js:207, 637 |
| LOOKAHEAD | 3 | sync_controller.js:658, 1101 |
| MAX_QUEUE | 8 | sync_controller.js:934 |
| _cacheMax | 20 | sync_controller.js:716, 1334, 1395, 827 |
| _checkpointBufferMax | 10 | sync_controller.js:718, 1377, 1415 |
| AUDIO_LEAD | 0.3s | sync_controller.js:366, 281, 340, 591 |
| LATE_AUDIO_THRESHOLD | 8.0s | sync_controller.js:370, 429 |
| MAX_RESCHEDULE_DELAY | 8.0s | sync_controller.js:381, 467 |
| READY_LEAD | 0.5s | sync_controller.js:274 |
| seek micro-threshold | 0.5s | content.js:617 |
| scheduler seek threshold | 1.5s | sync_controller.js:388 |
| ASR_SAMPLE_RATE | 16000 Hz | offscreen.js:212, 312, 330 |
| ASR_CHUNK_SECONDS | 2.0s | offscreen.js:213, 321 |
| ASR_CHUNK_SILENCE_SKIP | 0.25 (RMS) | offscreen.js:214, 251 |
| ASR_RETRY_MS | 30000ms | sync_controller.js:1015 |
| offscreen translate timeout | 15000ms | service_worker.js:104 |
| TTS fetch timeout | 10000ms | service_worker.js:128 |
| Streaming TTS timeout | 30000ms | service_worker.js:167 |
| ASR fetch timeout | 20000ms | service_worker.js:360 |
| health check timeout | 3000ms | service_worker.js:398, popup.js:56 |
| banner display timeout | 20000ms | sync_controller.js:1445, 1071 |
| periodic cleanup interval | 30000ms | sync_controller.js:667 |
| signature eviction TTL | 300000ms (5min) | sync_controller.js:1610 |

---

## 17. 200-Word System Summary

AakashVani is a Chrome Manifest V3 extension that performs live AI dubbing of YouTube videos into six Indic languages (Telugu, Hindi, Kannada, Tamil, Malayalam, Marathi). The system captures captions via YouTube's native TextTrack API (primary) with a DOM-scraping fallback, processes them through a revision-aware transcript pipeline that handles YouTube's progressive cue growth, sliding-window captions, and ASR corrections without duplicating or losing speech, then translates and synthesizes audio synced to the video timeline.

The architecture separates concerns: `content.js` captures and stabilizes captions (300ms stability timer, word-level diffing); `TranscriptController` performs append-only reconciliation, stability-aware commitment, and phrase segmentation with a formal segment lifecycle (committed→translating→synthesizing→queued→playing→completed); `SyncController` orchestrates a 3-stage pipeline (translation→TTS→scheduling) with LRU caches for translations and audio, a generation counter for instant invalidation on seek or language switch, and optional ASR fallback via tab-capture + faster-whisper; `TimelineScheduler` schedules segments by video.currentTime using ready-time scheduling (500ms lead) with configurable late-segment policy (default: drop); a service worker manages the offscreen document (required for Chrome Translator API), routes translation/TTS/ASR to a local FastAPI backend (Piper ONNX for TTS, faster-whisper for ASR), and persists settings.

Translation uses Chrome's on-device Translator API (edge mode) with Sarvam API fallback (cloud mode); TTS defaults to local Piper ONNX with optional Sarvam Bulbul cloud. All components are unit-tested (462 extension + 123 backend assertions) with deterministic VM-based harnesses; real-browser E2E verification is blocked by environment limitations.

---

## 18. Gap List

| Area | Status | Evidence |
|------|--------|----------|
| Source-time segment identity | **YES** | Segments carry `startTime`/`endTime` from caption; `originalTargetStart` preserves caption timeline (transcript_controller.js:574-580, sync_controller.js:319) |
| Translation cache | **YES** | LRU Map, key=`text|lang|mode`, max 20, in-memory (sync_controller.js:714, 1302-1339) |
| Audio cache | **YES** | LRU Map, key=`translated|lang|backend`, max 20, includes provider to avoid collision (sync_controller.js:715, 1357-1400) |
| Epoch/generation counter on seek | **YES** | `_generation` incremented on `flush()`, seek, language switch; segments carry generation; `invalidateStaleGenerations()` discards old (sync_controller.js:661, 865, 1525, 99-123) |
| Playhead-priority scheduling | **YES** | Ready-time scheduling: `targetStart = max(now+0.5s, captionTime-0.3s)` prefers ready-time when stale, caption-time when fresh (sync_controller.js:274-282) |
| Prefetching ahead of playhead | **YES** | `LOOKAHEAD=3` concurrent pipeline; speculative TTS on growth observations caches audio before commit (sync_controller.js:658, 1101, 803-837) |
| Stale-segment drop policy | **YES** | `LATE_AUDIO_THRESHOLD=8s`, `LATE_POLICY='drop'` (configurable: play/compress/reschedule) with `MAX_RESCHEDULE_DELAY=8s` bound (sync_controller.js:370-381, 429-531) |
| Latency instrumentation | **YES** | Per-segment `timings` (7 timestamps) + derived `latency` (5 metrics); aggregated percentiles in `getEvidenceReport()` (transcript_controller.js:596-617, sync_controller.js:1195-1293) |
| Per-stage timing logs | **YES** | Translation/TTS/scheduling/playback timestamps recorded; `getEvidenceReport()` computes p50/p95/p99 for each stage (transcript_controller.js:708-717, sync_controller.js:1244-1280) |
| Language-switch cancellation | **YES** | Generation increment + cache clear + segment invalidation + pipeline generation check (sync_controller.js:865-873, 1096, 1107, 1110, 1144, 1296, 1342, 1344, 1408) |
| Rate-change handling | **PARTIAL** | Pause/play handled; `ratechange` NOT handled; `preservesPitch=true` on audio; drift monitor disabled due to playbackRate desync (content.js:625-626, sync_controller.js:637-640) |
| Real-browser end-to-end test | **NO** | Blocked: no Chrome/WebDriver in environment; tabCapture requires user gesture; all tests are deterministic VM-based (FINAL_AUDIT_REPORT.md:37-39, 238-240) |

---

## 19. Candidate Slide Topics

| # | Title | What It Shows |
|---|-------|---------------|
| 1 | **Revision-Aware Transcript Reconciliation** | Append-only committed prefix + word-level residual diff against pending region only; handles growth, slide, replace, truncation, genuine-repeat with cue-time signatures |
| 2 | **Stability-Aware Commitment & Phrase Segmentation** | Two-tier commit: min-stability (300ms+2obs) for ≥4-word phrases, phrase-boundary (punctuation) immediate, max-wait (2000ms) forced; short fragments accumulate |
| 3 | **Ready-Time Scheduling Eliminates 2-8s Lateness** | Segments scheduled at `max(now+500ms, captionTime-300ms)` — prefers readiness over original timestamp, eliminating pipeline-latency-induced drift |
| 4 | **Generation Counter for Instant Invalidation** | Monotonic generation incremented on seek/language-switch; `TimelineScheduler.invalidateStaleGenerations()` discards all non-completed old-generation segments in one pass |
| 5 | **Dual TTS Backends with Provider-Isolated Caching** | Piper ONNX (local) + Sarvam Bulbul (cloud); TTS cache key includes backend so audio never collides; speculative TTS caches growth audio early |
| 6 | **ASR Fallback: Opt-In, Gesture-Gated, Tab-Capture** | User-toggle → tabCapture → offscreen 16kHz capture → faster-whisper → same transcript pipeline; auto-activates on 8s caption staleness, deactivates on recovery |
| 7 | **Per-Stage Latency Instrumentation** | 7 timestamps per segment (sourceAvailable→translation→TTS→queue→play→complete); aggregated p50/p95/p99 in evidence report; prefetch/language-switch/resource stats |
| 8 | **Deterministic Replay Benchmarks Over Adversarial Traces** | Virtual-clock harness replays 6 encoded YouTube caption patterns × 4 strategies; measures commits, duplicates, omissions, fragments, latency, CPU, memory |

---

## 20. Needs the Author

1. **Why 300ms stability timer?** Was this tuned for YouTube's caption update cadence, or derived from ASR correction latency?
2. **Why MAX_STABILITY_MS = 2000ms?** What's the worst-case YouTube caption stabilization time observed?
3. **Why LOOKAHEAD = 3?** How was pipeline depth chosen — memory vs latency tradeoff?
4. **Why LATE_AUDIO_THRESHOLD = 8s?** Based on measured P99 translation+TTS latency, or heuristic?
5. **Why LATE_POLICY default 'drop' not 'reschedule'?** Is overlap from reschedule perceptually worse than silence gaps?
6. **What prompted the sliding-window anchor fix (Bug 11)?** Was there a specific YouTube video pattern that broke the earlier logic?
7. **Why 4-word minimum for stable commit?** Empirical threshold from fragment analysis?
8. **Is the 0.5s micro-seek threshold based on YouTube's seek granularity?**
9. **Why does `checkDrift()` remain disabled?** Was `playbackRate` compensation tried and found to desync?
10. **What is the real-world P99 pipeline latency (translation+TTS) measured in manual testing?**
11. **Why are checkpoints per-language not per-voice?** Piper has multiple voices per language — is voice selection fixed?
12. **Has the ASR dub-audio feedback loop (capture picks up own TTS) been observed in manual testing?**
13. **Why no `ratechange` handler?** Is YouTube playbackRate change rare enough to ignore?
14. **What is the memory profile over 1+ hour sessions?** Periodic cleanup runs every 30s — is it sufficient?
15. **Why `MAX_RECENT_IDS = 200` in TranscriptController vs 100 in content.js?** Different dedup scopes?
16. **Is there a plan for IndexedDB persistence of translation/TTS caches across reloads?**
17. **What Sarvam API latency was observed in cloud mode testing?**
18. **Why 500ms READY_LEAD?** Tradeoff between scheduling accuracy and buffer underrun risk?</think>
<tool_call>
<function=shell>
<parameter=command>
wc -l /home/rushi/aakashvani/PROJECT_STATE.md