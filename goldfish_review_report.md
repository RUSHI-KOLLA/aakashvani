# Goldfish Annotated Review Report

**Target:** `docs/superpowers/plans/2026-11-09-revisitable-dubbing-hardening.md` (full file)

## Prioritized Findings & AI Suggestions

### [Issue 1] [Architectural Compatibility] - Severity: Blocker
*   **Affected Scope:** Entire plan (Tasks 1–6)
*   **Discrepancy Description:** "Can we implement this plan without changing existing architecture?"
*   **Rationale:** The plan claims additive-only changes, but adding IndexedDB persistence, ratechange handling, metrics aggregation, and E2E harness could require architectural shifts (new modules, new data flows, new lifecycle hooks).
*   ***AI Suggestion:*** CONTEST
*   ***Justification:*** Evidence from current codebase (PROJECT_STATE.md) shows:
    1. **Pipeline is modular** — `content.js → TranscriptController → SyncController → TimelineScheduler` with clear interfaces. Each Task targets one module or adds a new sibling module.
    2. **No interface changes** — Tasks 1–3 add methods to existing classes (`handleRateChange`, `recordSeek`, cache hydration) without altering signatures. Tasks 2 & 4 introduce new classes (`PersistentCache`, `MetricsCollector`) that *consume* existing stats, not produce them.
    3. **Generation counter already exists** — Tasks 1 & 3 extend its use; they don't replace it.
    4. **Ready-time scheduling unchanged** — Task 1 only stretches/compresses `targetEnd` for pending segments; `targetStart` formula (`max(now+0.5s, captionTime−0.3s)`) is untouched.
    5. **Cache keys stable** — `PersistentCache` hydrates the *same* Maps (`_translationCache`, `_ttsCache`) with the *same* keys (`text|lang|mode`, `translated|lang|backend`). No key schema change.
    6. **Settings system extensible** — `chrome.storage.onChanged` already handles `ducking`, `mode`, `language`, `apiKey`, `ttsBackend`, `asrFallback`. Task 6 adds 4 more keys using the same pattern.
    7. **No new IPC** — All communication stays within extension process (content script ↔ SyncController ↔ Scheduler). Service worker and offscreen document untouched.
*   ***Proposed Edit:*** None. The plan is architecturally compatible as written.

### [Issue 2] [IndexedDB Complexity] - Severity: Major
*   **Affected Scope:** Task 2 (`PersistentCache`)
*   **Discrepancy Description:** IndexedDB adds async initialization, schema migration risk, and storage quota limits.
*   **Rationale:** Chrome extensions have strict storage quotas; async `init()` in `SyncController` constructor could block pipeline startup.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** Valid concern. IndexedDB is async and can fail. The plan assumes `await init()` in constructor works, but constructor cannot be async in current class pattern.
*   ***Proposed Edit:***
    *   Location: `SyncController` constructor (plan line ~120)
    *   Change: Move cache initialization to an `async initialize()` method called after construction, or use a top-level `await` in module scope (since content scripts are modules). Add fallback: if IndexedDB unavailable, operate in-memory only (degrade gracefully).

### [Issue 3] [E2E Harness Dependency] - Severity: Major
*   **Affected Scope:** Task 5 (`test_browser_e2e.js`)
*   **Discrepancy Description:** Playwright requires headed Chrome, tabCapture permission, and a running backend — may not work in CI.
*   **Rationale:** The plan assumes local execution. No CI/CD integration specified.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** Real-browser verification is a global constraint. The harness must be runnable locally with one command.
*   ***Proposed Edit:***
    *   Location: Task 5 steps
    *   Change: Add `npm run test:e2e` script that starts backend, builds extension, runs Playwright with `--headed` flag, and prints metrics report to console. Document manual run steps in README.

### [Issue 4] [Metrics Overhead] - Severity: Nit
*   **Affected Scope:** Task 4 (`MetricsCollector`)
*   **Discrepancy Description:** Accumulating arrays of all segment latencies could grow unbounded in long sessions.
*   **Rationale:** Plan says "bounded memory" but `MetricsCollector` arrays have no cap.
*   ***AI Suggestion:*** PROPOSE FIX
*   ***Justification:*** Easy fix: cap arrays at 1000 entries (reservoir sampling or circular buffer).
*   ***Proposed Edit:***
    *   Location: `MetricsCollector` class (plan line ~280)
    *   Change: Add `MAX_SAMPLES = 1000`; on push, if length > MAX_SAMPLES, `shift()` oldest.

---

## Summary

| Category | Count |
|----------|-------|
| CONTEST | 1 (core architectural claim — **plan stands**) |
| PROPOSE FIX | 3 (IndexedDB init, E2E runnability, metrics bounding) |
| ESCALATE | 0 |
| DECLINE | 0 |

**Verdict:** The plan **can be implemented without changing existing architecture**. The 3 proposed fixes are implementation details within the plan's own tasks, not architectural changes.