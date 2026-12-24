# Non-Monotonic SVO-to-SOV Streaming Latency Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement a production-grade streaming audio system with a deterministic jitter buffer, adaptive time-stretching, and closed-loop telemetry.

**Architecture:** A two-layer design separating a **Deterministic Core** (scheduling logic, buffer health, rate control) from a **Playout Adapter** (Web Audio API, gain ramps). The core is verified by sandbox invariants (gapless `nextDue` scheduling); the adapter provides real-world acoustic quality in Chrome.

**Tech Stack:** JavaScript (Extension), FastAPI/Python (Backend), Web Audio API.

**Spec:** 
- Layer 1: Deterministic Core (Jitter buffer, gapless clock, adaptive rate, underrun tracker) - Sandbox proven.
- Layer 2: Production Browser & Backend Plumbing (Web Audio, dual-engine streaming, real telemetry).
- Zero fake gimmicks, zero hallucinated text predictions, zero throwaway mock logic.

## Global Constraints

- **Playback Rate Range:** 0.90x – 1.15x (smooth scaling).
- **Cushioning:** Adaptive `jitterReady()` threshold (1-6 chunks).
- **Ramps:** `linearRampToValueAtTime` (30ms) for segment onsets and underrun fades.
- **Backend:** FastAPI with `/api/v1/telemetry/buffer` ingest.
- **Tests:** Must maintain green status for all 18 extension suites + new invariant tests.

## Review Focus

- **Gapless Scheduling:** Assert `nextDue` cursor has zero drift over 100+ chunks.
- **Rate Monotonicity:** Rate must never jitter; must use EWMA or smooth steps to prevent audio artifacts.
- **Telemetry Loop:** Backend advice (scaling/cushion) must be applied by client in next sample period.
- **Semantic Gating:** Ensure force-commit timer doesn't break SOV word order for short fragments.
- **Memory Safety:** `URL.revokeObjectURL` must be called for all buffer/blob sources.

---

### Task 1: Baseline Stabilization & Sandbox Integrity
**Files:**
- Modify: `extension/tests/test_word_loss_regression.js`
- Modify: `extension/tests/test_persistent_cache.js`
- Modify: `extension/tests/test_caption_pipeline.js`

- [ ] **Step 1: Fix `test_word_loss_regression.js`**
  - Add `PersistentCache` class to the VM sandbox in `createEnv()`.
  - Run: `node extension/tests/test_word_loss_regression.js`
  - Expected: PASS
- [ ] **Step 2: Fix `test_persistent_cache.js`**
  - Ensure the test awaits `init()` before hydration checks; fix `FakeIndexedDB` if it misses `onupgradeneeded` triggers.
  - Run: `node extension/tests/test_persistent_cache.js`
  - Expected: PASS
- [ ] **Step 3: Fix `test_caption_pipeline.js`**
  - Resolve `got 0` failures by ensuring `PersistentCache` is ready and `tabId` is mocked so `content.js` doesn't early-exit.
  - Run: `node extension/tests/test_caption_pipeline.js`
  - Expected: PASS
- [ ] **Step 4: Commit**
  - `git add extension/tests/ && git commit -m "test: stabilize sandbox baseline"`

### Task 2: Deterministic Core (Jitter Buffer & Adaptive Rate Controller)
**Files:**
- Create: `extension/src/popup/jitter_buffer.js`
- Create: `extension/tests/test_jitter_buffer.js`

**Interfaces:**
- Produces: `JitterBuffer` class.
- Signature: `push(pcm16, duration, sampleRate)`, `pop() -> chunk`, `getScalingFactor() -> float`.

- [ ] **Step 1: Write invariant tests**
  - Mock a jittery producer; assert `nextDue` remains gapless.
  - Assert `getScalingFactor()` stays within 0.90x-1.15x.
- [ ] **Step 2: Implement `JitterBuffer`**
  - Core logic: cursor-based `nextDue` clock, depth-based scaling factor.
- [ ] **Step 3: Verify core invariants**
  - Run: `node extension/tests/test_jitter_buffer.js`
  - Expected: PASS
- [ ] **Step 4: Commit**
  - `git add extension/src/popup/jitter_buffer.js extension/tests/test_jitter_buffer.js && git commit -m "feat: add deterministic jitter buffer core"`

### Task 3: Web Audio Adapter (Production Playout & Ramps)
**Files:**
- Create: `extension/src/popup/audio_playout.js`
- Modify: `extension/src/manifest.json`

**Interfaces:**
- Consumes: `JitterBuffer`.
- Produces: `AudioPlayoutNode` (manages `AudioContext`).

- [ ] **Step 1: Implement `AudioPlayoutNode`**
  - Create the graph: `BufferSource -> GainNode -> Destination`.
  - Implement `push()` to feed the internal `JitterBuffer` and trigger playout.
- [ ] **Step 2: Implement Pop Prevention**
  - Add 30ms linear ramps to `GainNode.gain` on chunk transitions and pauses.
- [ ] **Step 3: Update Manifest**
  - Add `popup/jitter_buffer.js` and `popup/audio_playout.js` to `content_scripts`.
- [ ] **Step 4: Verify against Mocks**
  - Assert `linearRampToValueAtTime` is called in the sandbox.
- [ ] **Step 5: Commit**
  - `git add extension/src/ && git commit -m "feat: add Web Audio playout adapter with gain ramps"`

### Task 4: Connect Streaming Pipeline (Producer in Service Worker)
**Files:**
- Modify: `extension/src/popup/service_worker.js`
- Modify: `extension/src/popup/sync_controller.js`

- [ ] **Step 1: Implement `TTS_STREAM` fetch in Service Worker**
  - Stream `fetch` response using `res.body.getReader()`.
  - Parse `[4-byte length][PCM]` framing and `chrome.tabs.sendMessage` chunks.
- [ ] **Step 2: Wire `SyncController` to Playout**
  - Replace `_playStreamingTtsChunk` body with `this._playout.push(msg)`.
  - Ensure `TTS_STREAM` is triggered when `ttsBackend === 'piper'`.
- [ ] **Step 3: Commit**
  - `git add extension/src/popup/ && git commit -m "feat: connect streaming pipeline to playout engine"`

### Task 4.5: Dual-Engine Routing (Piper vs Sarvam)
**Files:**
- Modify: `extension/src/popup/service_worker.js`
- Modify: `extension/src/popup/sync_controller.js`

- [ ] **Step 1: Implement Engine Routing**
  - If `backend === 'sarvam'`, use non-streaming `TTS_ONLY` path with buffer-emulation for `JitterBuffer`.
  - If `backend === 'piper'`, use `TTS_STREAM`.
- [ ] **Step 2: Implement Sarvam-to-Jitter mapping**
  - Wrap the single-blob Sarvam response into the `JitterBuffer` (as one large chunk or split sentences).
- [ ] **Step 3: Commit**
  - `git commit -m "feat: implement dual-engine routing (Piper streaming / Sarvam block)"`

### Task 5: Closed-Loop Telemetry & Backend Feedback
**Files:**
- Create: `backend/app/routers/telemetry.py`
- Modify: `backend/app/main.py`
- Modify: `extension/src/popup/sync_controller.js`

- [ ] **Step 1: Implement Backend Ingest**
  - Create `/api/v1/telemetry/buffer` route.
  - Logic: Return `PlayoutAdvice(scaling_factor, cushion_chunks)` based on recent history.
- [ ] **Step 2: Implement Client Reporter**
  - Add periodic `_sampleBufferHealth()` to `SyncController`.
  - Apply `advice.scaling_factor` to `AudioPlayoutNode`.
- [ ] **Step 3: Verify Telemetry Loop**
  - Run backend unit tests and sandbox integration test.
- [ ] **Step 4: Commit**
  - `git add . && git commit -m "feat: implement closed-loop telemetry (buffer-aware synthesis)"`

### Task 6: Semantic SOV Gating (Stability Refinement)
**Files:**
- Modify: `extension/src/popup/transcript_controller.js`

- [ ] **Step 1: Refine `_checkStability`**
  - Implement `MIN_PHRASE_WORDS: 6` gating for fragments lacking punctuation.
  - Enforce punctuation as the *required* trigger before 4.0s hard-cap.
- [ ] **Step 2: Verify Stability**
  - Run `extension/tests/test_transcript_controller.js`.
- [ ] **Step 3: Commit**
  - `git commit -m "feat: implement semantic SOV gating for phrase commitment"`
