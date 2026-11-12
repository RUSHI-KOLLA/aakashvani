// AakashVani Jitter Buffer — Deterministic Core
// Pure JavaScript, zero browser globals. Runs in Node.js VM sandbox.
// Controls playback rate (0.90x–1.15x) and adaptive cushioning (1–6 chunks)
// to absorb network jitter in streaming TTS playback.

/**
 * JitterBuffer — cursor-based queue with adaptive rate control.
 * 
 * Control Law:
 * - Target depth = 3 chunks
 * - scaling = 1.0 - 0.02 * (depth - target) → clamped to [0.90, 1.15]
 * - nextDue cursor: first chunk at simulated currentTime (0); each subsequent at prevStart + duration / scaling_at_push_time
 * - EWMA for adaptive cushion: cushion = clamp(1, 6, round(EWMA_latency / 400ms))
 */
class JitterBuffer {
  constructor(options = {}) {
    // Configuration (can be overridden for testing)
    this.targetDepth = options.targetDepth ?? 3;
    this.minScaling = options.minScaling ?? 0.90;
    this.maxScaling = options.maxScaling ?? 1.15;
    this.scalingGain = options.scalingGain ?? 0.02;
    this.ewmaAlpha = options.ewmaAlpha ?? 0.25;  // EWMA smoothing factor
    this.cushionMsPerChunk = options.cushionMsPerChunk ?? 400;  // 400ms per cushion step
    this.minCushion = options.minCushion ?? 1;
    this.maxCushion = options.maxCushion ?? 6;

    // Internal state
    this._queue = [];                    // Array of { pcm16, duration, sampleRate, scheduledStart }
    this._ewmaLatency = 0;               // EWMA of inter-chunk latency (ms)
    this._cushion = this.minCushion;     // Adaptive cushion threshold (chunks)
    this._simulatedCurrentTime = 0;      // Simulated currentTime (starts at 0)
  }

  /**
   * Push a PCM16 chunk into the buffer.
   * @param {Uint8Array} pcm16 - Raw 16-bit PCM audio data
   * @param {number} duration - Chunk duration in seconds
   * @param {number} sampleRate - Sample rate in Hz
   */
  push(pcm16, duration, sampleRate) {
    if (!(pcm16 instanceof Uint8Array)) {
      throw new TypeError('pcm16 must be a Uint8Array');
    }
    if (typeof duration !== 'number' || duration <= 0) {
      throw new TypeError('duration must be a positive number');
    }
    if (typeof sampleRate !== 'number' || sampleRate <= 0) {
      throw new TypeError('sampleRate must be a positive number');
    }

    // Scaling at push time is based on depth AFTER this chunk is added
    const depthAfterPush = this._queue.length + 1;
    const scalingAtPush = this._computeScalingAtDepth(depthAfterPush);
    
    let scheduledStart;
    
    if (this._queue.length === 0) {
      // First chunk starts at simulated currentTime
      scheduledStart = this._simulatedCurrentTime;
    } else {
      // Subsequent chunks: previous chunk's scheduledStart + previous chunk's duration / previous chunk's scalingAtPush
      const lastChunk = this._queue[this._queue.length - 1];
      scheduledStart = lastChunk.scheduledStart + lastChunk.duration / lastChunk.scalingAtPush;
    }

    const chunk = { 
      pcm16, 
      duration, 
      sampleRate, 
      scheduledStart,
      scalingAtPush  // Store scaling used for scheduling this chunk
    };
    this._queue.push(chunk);
  }

  /**
   * Compute scaling factor for a given depth (without modifying state).
   * @param {number} depth - Queue depth
   * @returns {number}
   */
  _computeScalingAtDepth(depth) {
    let scaling = 1.0 - this.scalingGain * (depth - this.targetDepth);
    if (scaling < this.minScaling) scaling = this.minScaling;
    if (scaling > this.maxScaling) scaling = this.maxScaling;
    return scaling;
  }

  /**
   * Pop the next chunk from the buffer.
   * Returns null if buffer is empty.
   * @returns {{pcm16: Uint8Array, duration: number, sampleRate: number, scalingAtPush: number} | null}
   */
  pop() {
    if (this._queue.length === 0) {
      return null;
    }

    const chunk = this._queue.shift();
    
    // Update EWMA latency based on actual vs expected timing
    // Latency = how late we are relative to scheduled start
    const now = this._simulatedCurrentTime;
    const latencyMs = Math.max(0, (chunk.scheduledStart - now) * 1000);
    this._ewmaLatency = this.ewmaAlpha * latencyMs + (1 - this.ewmaAlpha) * this._ewmaLatency;
    this._updateCushion();

    // Advance simulated time by the chunk's duration at current scaling (playback rate)
    const currentScaling = this.getScalingFactor();
    this._simulatedCurrentTime += chunk.duration / currentScaling;

    // If queue is now empty, reset simulated time for next sequence
    if (this._queue.length === 0) {
      this._simulatedCurrentTime = 0;
    }

    // Return chunk with scalingAtPush for correct playback rate
    return { pcm16: chunk.pcm16, duration: chunk.duration, sampleRate: chunk.sampleRate, scalingAtPush: chunk.scalingAtPush };
  }

  /**
   * Get the current playback rate scaling factor (clamped 0.90–1.15).
   * scaling = 1.0 - 0.02 * (depth - target)
   * @returns {number}
   */
  getScalingFactor() {
    const depth = this.getDepth();
    let scaling = 1.0 - this.scalingGain * (depth - this.targetDepth);
    if (scaling < this.minScaling) scaling = this.minScaling;
    if (scaling > this.maxScaling) scaling = this.maxScaling;
    return scaling;
  }

  /**
   * Get current queue depth (number of chunks waiting).
   * @returns {number}
   */
  getDepth() {
    return this._queue.length;
  }

  /**
   * Get the nextDue cursor (monotonic, in seconds).
   * This is the scheduled start time for the next chunk to be popped.
   * @returns {number}
   */
  getNextStartTime() {
    if (this._queue.length === 0) {
      return this._simulatedCurrentTime;
    }
    return this._queue[0].scheduledStart;
  }

  /**
   * Check if buffer has enough chunks to start/resume playback.
   * Uses adaptive cushion threshold (1–6 chunks based on EWMA latency).
   * @returns {boolean}
   */
  jitterReady() {
    return this.getDepth() >= this._cushion;
  }

  /**
   * Get the current adaptive cushion threshold.
   * @returns {number}
   */
  getCushion() {
    return this._cushion;
  }

  /**
   * Get the current EWMA latency estimate (ms).
   * @returns {number}
   */
  getEwmaLatency() {
    return this._ewmaLatency;
  }

  /**
   * Update adaptive cushion based on EWMA latency.
   * cushion = clamp(1, 6, round(EWMA_latency / 400ms))
   */
  _updateCushion() {
    const rawCushion = Math.round(this._ewmaLatency / this.cushionMsPerChunk);
    this._cushion = Math.max(this.minCushion, Math.min(this.maxCushion, rawCushion));
  }

  /**
   * Clear the buffer and reset state.
   */
  clear() {
    this._queue = [];
    this._ewmaLatency = 0;
    this._cushion = this.minCushion;
    this._simulatedCurrentTime = 0;
  }

  /**
   * Get a snapshot of internal state for debugging/observability.
   * @returns {object}
   */
  getState() {
    return {
      depth: this.getDepth(),
      scaling: this.getScalingFactor(),
      nextDue: this.getNextStartTime(),
      cushion: this.getCushion(),
      ewmaLatencyMs: this.getEwmaLatency(),
      jitterReady: this.jitterReady(),
      simulatedCurrentTime: this._simulatedCurrentTime,
    };
  }
}

// Export for both Node.js (tests) and browser (if needed via module)
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { JitterBuffer };
}