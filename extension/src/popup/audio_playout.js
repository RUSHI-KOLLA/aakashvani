// AakashVani Audio Playout Node — Web Audio Adapter
// Wraps JitterBuffer with real AudioContext, GainNode, and pop-free ramps.
// Graph: AudioBufferSourceNode → GainNode → Destination (NEVER direct to destination)
// 30ms linear ramps on GainNode.gain at chunk boundaries and on duck().

// In Node.js tests, require JitterBuffer. In browser, use the global class binding
// created by jitter_buffer.js (loaded first via manifest ordering).
// IMPORTANT: do NOT declare `var JitterBuffer` here, even inside this if-block —
// `var` hoists to script scope, colliding with the lexical `class JitterBuffer`
// binding from jitter_buffer.js in the same Chrome isolated world
// → "Identifier 'JitterBuffer' has already been declared" SyntaxError at parse time,
// which kills this whole file (AudioPlayoutNode never loads → captions fail).
const JitterBufferImpl = (typeof module !== 'undefined' && module.exports)
  ? require('./jitter_buffer.js').JitterBuffer
  : JitterBuffer;

/**
 * AudioPlayoutNode — manages Web Audio playout with jitter absorption and pop prevention.
 * 
 * @param {Object} options - Configuration options
 * @param {AudioContext} [options.audioContext] - Optional existing AudioContext (for testing)
 * @param {number} [options.rampDurationMs=30] - Ramp duration in milliseconds
 * @param {number} [options.defaultGain=1.0] - Default gain level
 */
class AudioPlayoutNode {
  constructor(options = {}) {
    this._rampDurationMs = options.rampDurationMs ?? 30;
    this._defaultGain = options.defaultGain ?? 1.0;
    this._duckLevel = 1.0;
    
    // Create or use provided AudioContext
    if (options.audioContext) {
      this._audioContext = options.audioContext;
      this._ownsAudioContext = false;
    } else if (typeof AudioContext !== 'undefined') {
      this._audioContext = new AudioContext();
      this._ownsAudioContext = true;
    } else if (typeof webkitAudioContext !== 'undefined') {
      this._audioContext = new webkitAudioContext();
      this._ownsAudioContext = true;
    } else {
      throw new Error('AudioContext not available');
    }
    
    // Create the audio graph: BufferSource → GainNode → Destination
    this._gainNode = this._audioContext.createGain();
    this._gainNode.gain.value = this._defaultGain;
    this._gainNode.connect(this._audioContext.destination);
    
    // Internal JitterBuffer for scheduling decisions
    this._jitterBuffer = new JitterBufferImpl();
    
    // Track scheduled sources for cleanup
    this._scheduledSources = [];
    
    // Track if we're currently in a ramp (for duck transitions)
    this._isDucking = false;
    
    // Resume AudioContext on first interaction (browser policy)
    this._ensureRunning();
  }
  
  /**
   * Ensure AudioContext is running (handle browser autoplay policy).
   */
  async _ensureRunning() {
    if (this._audioContext.state === 'suspended') {
      try {
        await this._audioContext.resume();
      } catch (e) {
        // Ignore - will resume on first user interaction
      }
    }
  }
  
  /**
   * Push a PCM16 audio chunk into the playout pipeline.
   * Feeds JitterBuffer, then schedules playback when jitterReady().
   * 
   * @param {Uint8Array} pcm16 - Raw 16-bit PCM audio data (interleaved if stereo)
   * @param {number} duration - Chunk duration in seconds
   * @param {number} sampleRate - Sample rate in Hz
   * @param {number} [channels=1] - Number of channels (1 or 2)
   */
  push(pcm16, duration, sampleRate, channels = 1) {
    if (!(pcm16 instanceof Uint8Array)) {
      throw new TypeError('pcm16 must be a Uint8Array');
    }
    if (typeof duration !== 'number' || duration <= 0) {
      throw new TypeError('duration must be a positive number');
    }
    if (typeof sampleRate !== 'number' || sampleRate <= 0) {
      throw new TypeError('sampleRate must be a positive number');
    }
    if (channels !== 1 && channels !== 2) {
      throw new TypeError('channels must be 1 or 2');
    }
    
    // Feed the jitter buffer
    this._jitterBuffer.push(pcm16, duration, sampleRate);
    
    // Try to schedule playback if buffer is ready
    this._scheduleIfReady(channels);
  }
  
  /**
   * Schedule chunks from JitterBuffer when ready.
   * Uses nextDue cursor for timing and applies adaptive playbackRate.
   * 
   * @param {number} channels - Number of audio channels
   */
  _scheduleIfReady(channels) {
    if (!this._jitterBuffer.jitterReady()) {
      return; // Wait for more chunks
    }
    
    // Ensure AudioContext is running
    this._ensureRunning();
    
    const now = this._audioContext.currentTime;
    
    // Process all ready chunks
    while (this._jitterBuffer.getDepth() > 0) {
      const chunk = this._jitterBuffer.pop();
      if (!chunk) break;
      
      const { pcm16, duration, sampleRate, scalingAtPush } = chunk;
      
      // Get the scheduled start time from JitterBuffer's cursor
      const scheduledStart = this._jitterBuffer.getNextStartTime();
      
      // Get adaptive scaling factor for time-stretch (use scaling at push time)
      const scaling = scalingAtPush;
      
      // Calculate when to start this chunk relative to AudioContext time
      // If scheduledStart is in the past, start immediately (with small lead)
      let startTime = scheduledStart;
      if (startTime < now) {
        startTime = now + 0.01; // 10ms lead to avoid scheduling in the past
      }
      
      // Create AudioBuffer from PCM16
      const audioBuffer = this._createAudioBuffer(pcm16, sampleRate, channels);
      
      // Create and configure BufferSource
      const source = this._audioContext.createBufferSource();
      source.buffer = audioBuffer;
      source.playbackRate.setValueAtTime(scaling, startTime);
      
      // Connect: BufferSource → GainNode → Destination
      source.connect(this._gainNode);
      
      // Apply 30ms linear ramp at chunk onset (pop prevention)
      this._applyOnsetRamp(startTime);
      
      // Schedule the source
      source.start(startTime);
      
      // Track for cleanup
      this._scheduledSources.push({ source, startTime, duration: duration / scaling });
      
      // Set up onended to clean up and potentially schedule next
      source.onended = () => {
        this._cleanupSource(source);
        // Apply 30ms ramp down at chunk end if no next chunk queued
        if (this._jitterBuffer.getDepth() === 0) {
          this._applyOffsetRamp(this._audioContext.currentTime);
        }
        // Try to schedule more chunks
        this._scheduleIfReady(channels);
      };
      
      // If there are more chunks, continue looping
      // The next iteration will use the updated nextDue from JitterBuffer
    }
  }
  
  /**
   * Create an AudioBuffer from PCM16 data.
   * 
   * @param {Uint8Array} pcm16 - Raw 16-bit PCM data
   * @param {number} sampleRate - Sample rate in Hz
   * @param {number} channels - Number of channels
   * @returns {AudioBuffer}
   */
  _createAudioBuffer(pcm16, sampleRate, channels) {
    const frameCount = pcm16.length / 2 / channels; // 2 bytes per sample
    const audioBuffer = this._audioContext.createBuffer(channels, frameCount, sampleRate);
    
    const int16 = new Int16Array(pcm16.buffer, pcm16.byteOffset, pcm16.length / 2);
    
    for (let ch = 0; ch < channels; ch++) {
      const channelData = audioBuffer.getChannelData(ch);
      for (let i = 0; i < frameCount; i++) {
        const sampleIndex = i * channels + ch;
        if (sampleIndex < int16.length) {
          channelData[i] = int16[sampleIndex] / 32768.0;
        }
      }
    }
    
    return audioBuffer;
  }
  
  /**
   * Apply 30ms linear ramp up at chunk onset (pop prevention).
   * 
   * @param {number} startTime - When the chunk starts playing
   */
  _applyOnsetRamp(startTime) {
    const gain = this._gainNode.gain;
    const rampEnd = startTime + this._rampDurationMs / 1000;
    
    // Cancel any scheduled changes at this time
    gain.cancelScheduledValues(startTime);
    
    // Set value at start time (beginning of ramp)
    gain.setValueAtTime(0, startTime);
    
    // Linear ramp to target gain over 30ms
    gain.linearRampToValueAtTime(this._defaultGain * this._duckLevel, rampEnd);
  }
  
  /**
   * Apply 30ms linear ramp down at chunk offset (pop prevention on underrun/pause).
   * 
   * @param {number} startTime - When to start the ramp down
   */
  _applyOffsetRamp(startTime) {
    const gain = this._gainNode.gain;
    const rampEnd = startTime + this._rampDurationMs / 1000;
    
    gain.cancelScheduledValues(startTime);
    gain.setValueAtTime(gain.value, startTime); // Current value
    gain.linearRampToValueAtTime(0, rampEnd);
  }
  
  /**
   * Duck the playout gain (for background audio ducking).
   * Uses 30ms linear ramp, not volume step.
   * 
   * @param {number} level - Duck level (0.0 to 1.0)
   * @param {number} [at] - AudioContext time to start ducking (default: now)
   */
  duck(level, at) {
    const when = at !== undefined ? at : this._audioContext.currentTime;
    const targetGain = this._defaultGain * Math.max(0, Math.min(1, level));
    const rampEnd = when + this._rampDurationMs / 1000;
    
    this._duckLevel = Math.max(0, Math.min(1, level));
    this._isDucking = level < 1.0;
    
    const gain = this._gainNode.gain;
    gain.cancelScheduledValues(when);
    gain.setValueAtTime(gain.value, when);
    gain.linearRampToValueAtTime(targetGain, rampEnd);
  }
  
  /**
   * Restore gain to default level (unduck).
   * Uses 30ms linear ramp.
   * 
   * @param {number} [at] - AudioContext time to start restoring (default: now)
   */
  unduck(at) {
    this.duck(1.0, at);
  }
  
  /**
   * Get the underlying JitterBuffer for observability.
   * @returns {JitterBuffer}
   */
  getJitterBuffer() {
    return this._jitterBuffer;
  }
  
  /**
   * Set maximum playback rate scaling factor (clamped to JitterBuffer limits).
   * Backend telemetry may recommend slowing down (scaling < 1.0) to prevent underruns.
   * @param {number} scaling - Scaling factor [0.90, 1.15]
   */
  setMaxScaling(scaling) {
    const clamped = Math.max(this._jitterBuffer.minScaling, Math.min(this._jitterBuffer.maxScaling, scaling));
    // Update JitterBuffer's maxScaling constraint
    this._jitterBuffer.maxScaling = clamped;
    // Note: minScaling stays at default 0.90, only max is constrained by backend advice
    console.log(`[AudioPlayoutNode] setMaxScaling: ${clamped.toFixed(3)}`);
  }
  
  /**
   * Set adaptive cushion threshold (chunks).
   * Backend telemetry recommends cushion based on P50 latency.
   * @param {number} cushion - Cushion chunks [1, 6]
   */
  setCushion(cushion) {
    const clamped = Math.max(this._jitterBuffer.minCushion, Math.min(this._jitterBuffer.maxCushion, cushion));
    this._jitterBuffer._cushion = clamped;
    console.log(`[AudioPlayoutNode] setCushion: ${clamped}`);
  }
  
  /**
   * Get the AudioContext.
   * @returns {AudioContext}
   */
  getAudioContext() {
    return this._audioContext;
  }
  
  /**
   * Get the GainNode (for advanced control).
   * @returns {GainNode}
   */
  getGainNode() {
    return this._gainNode;
  }
  
  /**
   * Get current playout state for debugging.
   * @returns {Object}
   */
  getState() {
    return {
      audioContextState: this._audioContext.state,
      gainValue: this._gainNode.gain.value,
      defaultGain: this._defaultGain,
      duckLevel: this._duckLevel,
      isDucking: this._isDucking,
      rampDurationMs: this._rampDurationMs,
      jitterBuffer: this._jitterBuffer.getState(),
      scheduledSources: this._scheduledSources.length,
    };
  }
  
  /**
   * Clear all scheduled sources and reset JitterBuffer.
   */
  clear() {
    // Stop and disconnect all scheduled sources
    for (const { source } of this._scheduledSources) {
      try {
        source.stop();
        source.disconnect();
      } catch (_) {}
      source.onended = null;
    }
    this._scheduledSources = [];
    
    // Reset gain to default with ramp
    const now = this._audioContext.currentTime;
    this._gainNode.gain.cancelScheduledValues(now);
    this._gainNode.gain.setValueAtTime(this._gainNode.gain.value, now);
    this._gainNode.gain.linearRampToValueAtTime(this._defaultGain, now + this._rampDurationMs / 1000);
    
    // Clear jitter buffer
    this._jitterBuffer.clear();
    
    this._duckLevel = 1.0;
    this._isDucking = false;
  }
  
  /**
   * Close the AudioContext and clean up resources.
   */
  async close() {
    this.clear();
    
    if (this._ownsAudioContext) {
      try {
        await this._audioContext.close();
      } catch (_) {}
    }
    
    this._gainNode.disconnect();
  }
  
  /**
   * Clean up a finished source.
   * @param {AudioBufferSourceNode} source 
   */
  _cleanupSource(source) {
    const idx = this._scheduledSources.findIndex(s => s.source === source);
    if (idx !== -1) {
      this._scheduledSources.splice(idx, 1);
    }
    try {
      source.disconnect();
    } catch (_) {}
    source.onended = null;
  }
}

// Export for both Node.js (tests) and browser
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { AudioPlayoutNode, JitterBuffer: JitterBufferImpl };
} else if (typeof window !== 'undefined') {
  // In browser, JitterBuffer is already global from jitter_buffer.js
  window.AudioPlayoutNode = AudioPlayoutNode;
}