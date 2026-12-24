// AakashVani MetricsCollector — session-level metrics aggregation.
// Aggregates from existing stats sources and produces a report with
// distributions (median, P90), not means.

class MetricsCollector {
  constructor() {
    this._sessionStart = Date.now();
    this._slotErrors = [];         // segment latenessMs from scheduler
    this._recoveryLatencies = [];  // seek recovery ms
    this._wordsHeard = 0;
    this._wordsRequested = 0;
    this._cacheHits = 0;
    this._cacheMisses = 0;
    this._contaminationCount = 0;
    this.MAX_SAMPLES = 1000;       // cap arrays to prevent unbounded growth
  }

  // Helper to push value and cap array at MAX_SAMPLES
  _pushAndCap(arr, value) {
    arr.push(value);
    if (arr.length > this.MAX_SAMPLES) {
      // Keep the most recent MAX_SAMPLES entries
      arr.splice(0, arr.length - this.MAX_SAMPLES);
    }
  }

  // Percentile calculation: returns p-th percentile (0-100)
  // Uses the same algorithm as the brief: sort, then ceil(pct/100 * length) - 1
  _percentile(arr, pct) {
    if (!arr.length) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    const idx = Math.ceil(pct / 100 * sorted.length) - 1;
    return sorted[Math.max(0, idx)];
  }

  recordSegmentPlayed(segment) {
    if (segment && typeof segment.latenessMs === 'number') {
      this._pushAndCap(this._slotErrors, segment.latenessMs);
    }
  }

  recordSeekRecovery(ms) {
    if (typeof ms === 'number' && ms >= 0) {
      this._pushAndCap(this._recoveryLatencies, ms);
    }
  }

  recordWordsHeard(count) {
    if (typeof count === 'number' && count > 0) {
      this._wordsHeard += count;
    }
  }

  recordWordsRequested(count) {
    if (typeof count === 'number' && count > 0) {
      this._wordsRequested += count;
    }
  }

  recordCacheHit() {
    this._cacheHits++;
  }

  recordCacheMiss() {
    this._cacheMisses++;
  }

  recordContamination() {
    this._contaminationCount++;
  }

  getReport() {
    const p = (arr, pct) => this._percentile(arr, pct);
    return {
      slotError: { median: p(this._slotErrors, 50), p90: p(this._slotErrors, 90) },
      recoveryLatency: { median: p(this._recoveryLatencies, 50), p90: p(this._recoveryLatencies, 90) },
      contentPreservationRatio: null, // Requires an independent reference transcript.
      completedTextRatio: this._wordsRequested ? this._wordsHeard / this._wordsRequested : null,
      cacheServiceRatio: (this._cacheHits + this._cacheMisses) ? this._cacheHits / (this._cacheHits + this._cacheMisses) : 1,
      contaminationCount: this._contaminationCount,
      sessionDurationMs: Date.now() - this._sessionStart,
    };
  }
}

window.MetricsCollector = MetricsCollector;
// CommonJS export for tests
if (typeof module !== 'undefined' && module.exports && typeof window === 'undefined') {
  module.exports = { MetricsCollector };
}