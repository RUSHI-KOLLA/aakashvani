// AakashVani sync controller — timeline-based audio synchronization.
// Translation + TTS for segment N+1 overlap while segment N is playing.
// Timeline scheduler synchronizes audio segments to YouTube video timeline.
//
// Phase 2: TranscriptController handles caption ingestion, revision-aware
// reconciliation, stability-aware commitment, and phrase segmentation.
// SyncController handles segment lifecycle: translate → TTS → playback scheduling.
//
// TranscriptController is loaded as a global (window.TranscriptController)
// via manifest.json content_scripts ordering.


// Minimal RIFF/WAVE duration reader for base64 audio (TTS cache entries store
// raw base64; we must know each clip's length to fit it into its cue slot).
function _wavSecondsFromBase64(b64) {
  try {
    const bin = atob(b64);
    if (bin.length < 44 || bin.slice(0, 4) !== 'RIFF' || bin.slice(8, 12) !== 'WAVE') return NaN;
    let off = 12, byteRate = 0, dataSize = 0;
    while (off + 8 <= bin.length) {
      const id = bin.substr(off, 4);
      const size = (bin.charCodeAt(off + 4) | (bin.charCodeAt(off + 5) << 8) | (bin.charCodeAt(off + 6) << 16) | (bin.charCodeAt(off + 7) << 24)) >>> 0;
      const body = off + 8;
      if (id === 'fmt ') {
        byteRate = bin.charCodeAt(body + 8) | (bin.charCodeAt(body + 9) << 8) | (bin.charCodeAt(body + 10) << 16) | (bin.charCodeAt(body + 11) << 24);
      } else if (id === 'data') {
        dataSize = size;
        break;
      }
      off = body + size + (size % 2); // chunks are word-aligned
    }
    if (!byteRate || !dataSize) return NaN;
    return dataSize / byteRate;
  } catch (_) { return NaN; }
}

class TimelineScheduler {
  constructor() {
    this.segments = [];
    this.currentIndex = 0;
    this.video = null;
    this._monitorTimer = null;
    this._tickTimer = null;
    this.duckLevel = 0;
    this._prevVolume = null;
    this._generation = 0;
    this.cacheWindowS = 30;
    this.latePolicy = 'reschedule';
    // Current video playback rate. Segments are scheduled in video-time, so a
    // rate change rescales their duration from the immutable base duration.
    this._currentRate = 1.0;
    // Monotonic sequence number assigned to each segment added to this scheduler.
    this._segmentSeq = 0;
    // Structured per-segment lifecycle log (for observability / regression).
    this.segmentLog = [];
    this._maxSegmentLog = 500;  // Reduced from 2000: each entry has full caption text
    // Per-segment metrics counters.
    this._segmentMetrics = {
      segmentsAdded: 0,
      segmentsPlayed: 0,
      syncMisses: 0,
      cueDroppedLate: 0,
      segmentsDiscarded: 0,
      segmentsRescheduled: 0,
      duplicateDiscards: 0,
      outOfOrder: 0,
      totalLatenessMs: 0,
      latenessSamples: 0,
    };
    // Optional hook: called when a segment's audio finishes (playing → completed)
    // SyncController uses it to advance the TranscriptController lifecycle.
    this.onSegmentCompleted = null;
    // Optional hook: called when a segment starts playing (queued → playing)
    this.onSegmentPlaying = null;
    // Optional hook: called when a segment starts playing with timing info
    this.onSegmentPlaybackTiming = null;
    // Optional hook: called when a segment is discarded as missed (too late)
    this.onSegmentMissed = null;
    // Optional hook: called when a segment is discarded as stale (too late for policy)
    this.onStaleDrop = null;
  }

  setGeneration(gen) {
    this._generation = gen;
  }

  // ---- Structured per-segment lifecycle logging (Research #4 / #12) ----
  logSegment(segmentId, event, extra = {}) {
    delete extra.caption_text;
    this.segmentLog.push({
      segment_id: segmentId,
      event,
      generation: this._generation,
      ts: Date.now(),
      ...extra,
    });
    // Keep the log bounded.
    if (this.segmentLog.length > this._maxSegmentLog) {
      this.segmentLog = this.segmentLog.slice(-Math.floor(this._maxSegmentLog / 2));
    }
  }

  // Get a snapshot of per-segment logs and aggregate metrics.
  getSegmentMetrics() {
    const m = this._segmentMetrics;
    const avgLateness = m.latenessSamples > 0 ? m.totalLatenessMs / m.latenessSamples : 0;
    const sorted = [...this.segmentLog]
      .filter((e) => e.event === 'played')
      .map((e) => e.lateness_ms)
      .filter((v) => v != null);
    const p90 = sorted.length
      ? sorted.sort((a, b) => a - b)[Math.ceil(0.9 * sorted.length) - 1]
      : 0;
    return {
      segmentsAdded: m.segmentsAdded,
      segmentsPlayed: m.segmentsPlayed,
      segmentsDiscarded: m.segmentsDiscarded,
      segmentsRescheduled: m.segmentsRescheduled,
      duplicateDiscards: m.duplicateDiscards,
      outOfOrder: m.outOfOrder,
      avgLatenessMs: Math.round(avgLateness),
      p90LatenessMs: Math.round(p90),
      syncMisses: m.syncMisses,
      cueDroppedLate: m.cueDroppedLate,
      syncLedger: this.segments
        .filter((s) => s.deltaMs != null)
        .map((s) => ({
          cueId: s.id,
          targetStart: Number(s.targetStart.toFixed(3)),
          sourceStart: s.caption.startTime,
          scheduleErrorMs: s.scheduleErrorMs,
          deltaMs: s.deltaMs,
          status: s.syncStatus,
        })),
      pendingSegments: this.segments.filter(
        (s) => s.state === 'ready' || s.state === 'playing'
      ).length,
      queueDepth: this.segments.length,
      segmentLog: this.segmentLog,
    };
  }

  // Invalidate all segments from previous generations (Research #6)
  // Task 3: Preserve segments within cacheWindowS for short rewinds
  invalidateStaleGenerations(currentGeneration, preserveCacheWindow = false) {
    let invalidated = 0;
    for (const seg of this.segments) {
      // Only discard segments from old generations if:
      // 1. segment is not completed/discarded
      // 2. AND (segment is beyond cache window OR segment is still being processed)
      //    Cache window preservation ONLY applies when preserveCacheWindow=true (backward seeks)
      const beyondCacheWindow = seg.targetStart < this.video.currentTime - this.cacheWindowS;
      const stillProcessing = seg.state === 'translating' || seg.state === 'synthesizing';
      const shouldDiscard = beyondCacheWindow || stillProcessing || !preserveCacheWindow;

      if (seg.generation < currentGeneration &&
          seg.state !== 'completed' &&
          seg.state !== 'discarded') {
        if (shouldDiscard) {
          seg.state = 'discarded';
          this._cleanupSegment(seg);
          this._segmentMetrics.segmentsDiscarded++;
          this.logSegment(seg.id, 'discarded', {
            sequence_number: seg.sequenceNumber,
            generation: seg.generation,
            drop_reason: beyondCacheWindow ? 'stale-generation-beyond-cache' : (stillProcessing ? 'stale-generation-processing' : 'stale-generation-flush'),
            caption_text: (seg.caption.text || '').slice(0, 120),
          });
          invalidated++;
        } else {
          // Preserved for a short rewind. Stop any active playback so audio
          // from the old position does not continue over the rewound video,
          // then promote it to the current generation so tick()'s
          // stale-generation guard does not discard it on the next pass.
          if (seg.state === 'playing') {
            try { seg.audio.pause(); } catch (_) {}
            try { seg.audio.currentTime = 0; } catch (_) {}
            seg.state = 'ready';
            seg.scheduledAt = null;
          }
          seg.preservedFromGeneration = seg.generation;
          seg.generation = currentGeneration;
        }
      }
    }
    if (invalidated > 0) {
      console.log(`[AakashVani] invalidated ${invalidated} stale segments from generation < ${currentGeneration} (preserveCacheWindow=${preserveCacheWindow})`);
      // Reset currentIndex to re-scan from beginning
      this.currentIndex = 0;
    }
    return invalidated;
  }

  // Effective source-clock lateness of a segment: how far behind the
  // original speech (caption start) playback would be now. The delayed
  // (buffered) clock reads source-seconds, so subtract the buffer delay.
  _sourceLateness(seg, now) {
    const src = seg.caption?.startTime ?? seg.originalTargetStart;
    if (src == null || now == null) return 0;
    return (now - (this._sourceDelaySec || 0)) - src;
  }

  // Video-time end of a playing segment's audio. Occupancy must be based on
  // the audio content duration divided by the effective playback rate, not
  // the slot targetEnd: using targetEnd overestimates occupancy by the rate
  // factor and inserts a ~0.3s silence gap before every chained segment.
  _expectedEnd(s) {
    if (s.playedAtVideo != null) {
      const content = s.audioDurationSeconds || s.audio?.duration || s.baseDuration || 0;
      const rate = s.effectiveRate || (this._currentRate * (s.correction || 1)) || 1;
      if (content > 0 && rate > 0) return s.playedAtVideo + content / rate;
    }
    return s.targetEnd;
  }

  setVideo(video) {
    const wasPlaying = this.segments.some(s => s.state === 'playing' && s.generation >= this._generation);
    globalThis.AV_traceSafe?.('video.set', {
      same: this.video === video,
      oldVolume: this.video ? this.video.volume : null,
      newVolume: video ? video.volume : null,
      ducked: this._prevVolume !== null,
    });
    const changed = this.video !== video;
    if (changed) this.duck(false);
    this.buffering = false;
    this.video = video;
    // A player element swap must not unmute the original while a dub is
    // still speaking: carry the attenuation to the new element.
    if (changed && wasPlaying && video) this.duck(true);
  }

  syncVolume() {
    const v = this.video;
    if (!v) return;
    if (this._prevVolume !== null && v.volume !== this._duckedVolume) {
      globalThis.AV_traceSafe?.('volume.sync.reduck', {
        volume: v.volume, ducked: this._duckedVolume, prev: this._prevVolume,
        level: this.duckLevel,
      });
      this._prevVolume = v.volume;
      this.duck(true);
    }
    for (const seg of this.segments) {
      if (seg.state !== 'playing') continue;
      seg.audio.muted = !!v.muted;
      seg.audio.volume = Math.min(1, (this._prevVolume ?? v.volume ?? 1) *
        (seg.caption.delivery ? 0.9 + (seg.caption.delivery.emphasis || 0) * 0.1 : 1));
    }
  }

  // Keep the player's chosen volume for the dub. Apply the original audio
  // mix continuously, including gaps between phrases, until playback stops.
  duck(on) {
    const v = this.video;
    if (!v) return;
    const before = v.volume;
    const prev = this._prevVolume;
    if (on) {
      if (this._prevVolume === null) this._prevVolume = v.volume;
      v.volume = Math.max(0, Math.min(this._prevVolume ?? 1, (this.duckLevel ?? 0) / 100));
      this._duckedVolume = v.volume;
    } else if (this._prevVolume !== null) {
      v.volume = this._prevVolume;
      this._prevVolume = null;
    }
    globalThis.AV_traceSafe?.('duck', {
      on, before, after: v.volume, prev, level: this.duckLevel,
      element: v.tagName || 'clock', playing: this.segments.filter(s => s.state === 'playing').length,
    });
  }

  // Start a periodic tick so segments play at their scheduled time even when
  // no caption/TTS event fires between now and the segment's targetStart.
  startTickMonitor() {
    if (this._tickTimer) return;
    this._tickTimer = setInterval(() => this.tick(), this.video?.delayed ? 25 : 100);
  }

  stopTickMonitor() {
    if (this._tickTimer) { clearInterval(this._tickTimer); this._tickTimer = null; }
  }

  // ---- P0-1: Insert sorted by targetStart — completion order never affects playback order ----
  // ---- Fix 3: Duplicate segment prevention — discard older segment if overlap + similar text ----
  addSegment(caption, audioBase64, audioDurationSeconds) {
    const seg = this._makeSegment(caption, audioBase64, audioDurationSeconds);
    const newText = (caption.text || '').trim().toLowerCase().replace(/[.!?।।…\u0964\u0965]+$/, '');

    // Helper: check if two texts are truly duplicates (same content)
    // NOT similar - sliding window captions have suffix/prefix overlap but are NOT duplicates.
    function textsDuplicate(a, b) {
      if (a === b) return true;
      // One is substring of the other WITHOUT significant addition = duplicate
      // "hello" vs "hello world" = NOT duplicate (growth)
      // "hello world" vs "hello" = duplicate (correction to shorter)
      if (a.length > 5 && a.includes(b) && a.length - b.length < 10) return true;
      if (b.length > 5 && b.includes(a) && b.length - a.length < 10) return true;
      return false;
    }

    // Helper: check if new text is a GROWTH of existing text (contains it + significant addition)
    function isGrowth(existing, incoming) {
      return incoming.startsWith(existing) && incoming.length > existing.length + 10;
    }

    // Helper: check if new text is a SLIDING WINDOW continuation of existing text
    // (new text starts with the end of existing text, then adds new content).
    // Require len < incoming.length: if the incoming text is entirely a suffix of
    // the existing text it adds no speech and must not count as a continuation.
    function isSlidingWindowContinuation(existing, incoming) {
      if (!incoming || incoming === existing) return false;
      const minLen = Math.min(existing.length, incoming.length, 80);
      for (let len = minLen; len >= 15; len--) {
        if (len < incoming.length && incoming.startsWith(existing.slice(-len))) return true;
      }
      return false;
    }

    // Check for overlapping segments with DUPLICATE text — discard the older one.
    // Never interrupt a segment that is currently playing; that would cut audio
    // off midway. Instead, skip the new segment when a playing segment covers
    // the same time range with duplicate content.
    // Use full time-range overlap (not just targetStart proximity).
    for (let i = this.segments.length - 1; i >= 0; i--) {
      const existing = this.segments[i];
      if (existing.state === 'discarded' || existing.state === 'completed' || existing.state === 'playing') continue;
      const existText = (existing.caption.text || '').trim().toLowerCase().replace(/[.!?।।…\u0964\u0965]+$/, '');
      // Full time-range overlap: segments overlap if neither is completely before the other
      const timeOverlap = !(existing.targetEnd <= seg.targetStart || seg.targetEnd <= existing.targetStart);
      if (timeOverlap && textsDuplicate(existText, newText)) {
        // Discard the older segment, keep the new one
        existing.state = 'discarded';
        this._cleanupSegment(existing);
        this._segmentMetrics.segmentsDiscarded++;
        this._segmentMetrics.duplicateDiscards++;
        globalThis.AV_traceSafe?.('scheduler.discard', {
          reason: 'duplicate', id: existing.id,
          text: (existing.caption.text || '').slice(0, 160),
          targetStart: existing.targetStart, targetEnd: existing.targetEnd,
        });
        this.logSegment(existing.id, 'discarded', {
          sequence_number: existing.sequenceNumber,
          generation: existing.generation,
          drop_reason: 'duplicate',
          caption_text: (existing.caption.text || '').slice(0, 120),
        });
        console.log(`[AakashVani] duplicate segment discarded: "[redacted]" (overlap @ ${existing.targetStart.toFixed(1)}s)`);
      }
    }

    // If a playing segment already covers this time range, check if new segment
    // is a duplicate, growth, or sliding window continuation.
    const isPlayingOverlap = this.segments.some(s =>
      s.state === 'playing' &&
      !(s.targetEnd <= seg.targetStart || seg.targetEnd <= s.targetStart)
    );
    if (isPlayingOverlap) {
      // Check if any playing segment has duplicate content
      const hasDuplicate = this.segments.some(s =>
        s.state === 'playing' &&
        !(s.targetEnd <= seg.targetStart || seg.targetEnd <= s.targetStart) &&
        textsDuplicate(
          (s.caption.text || '').trim().toLowerCase().replace(/[.!?।।…\u0964\u0965]+$/, ''),
          newText
        )
      );
      // Check if new segment is a growth of any playing segment
      const isGrowthOfPlaying = this.segments.some(s =>
        s.state === 'playing' &&
        !(s.targetEnd <= seg.targetStart || seg.targetEnd <= s.targetStart) &&
        isGrowth(
          (s.caption.text || '').trim().toLowerCase().replace(/[.!?।।…\u0964\u0965]+$/, ''),
          newText
        )
      );
      // Check if new segment is a sliding window continuation of any playing segment
      const isSlidingWindowOfPlaying = this.segments.some(s =>
        s.state === 'playing' &&
        !(s.targetEnd <= seg.targetStart || seg.targetEnd <= s.targetStart) &&
        isSlidingWindowContinuation(
          (s.caption.text || '').trim().toLowerCase().replace(/[.!?।।…\u0964\u0965]+$/, ''),
          newText
        )
      );
      // Skip only if duplicate AND not growth AND not sliding window continuation
      if (hasDuplicate && !isGrowthOfPlaying && !isSlidingWindowOfPlaying) {
        globalThis.AV_traceSafe?.('scheduler.skip', { reason: 'duplicate-while-playing', text: newText.slice(0, 160) });
        console.log(`[AakashVani] skipping duplicate segment while audio playing: "[redacted]"`);
        return;
      }
      // Allow growth and sliding window continuations (will play after current finishes)
    }

    let insertIdx = this.segments.length;
    for (let i = 0; i < this.segments.length; i++) {
      if (this.segments[i].targetStart > seg.targetStart) {
        insertIdx = i;
        break;
      }
    }
    this.segments.splice(insertIdx, 0, seg);
    // If we inserted before currentIndex, bump it so we don't skip
    if (insertIdx <= this.currentIndex) this.currentIndex = insertIdx;
    globalThis.AV_traceSafe?.('scheduler.add', {
      id: seg.id, text: (caption.text || '').slice(0, 160),
      targetStart: seg.targetStart, targetEnd: seg.targetEnd,
      videoTime: this.video ? this.video.currentTime : null,
      playing: this.segments.filter(s => s.state === 'playing').length,
      audioDur: seg.audioDurationSeconds, fitRate: seg.fitRate,
    });
  }

  _makeSegment(caption, audioBase64, audioDurationSeconds) {
    const audio = this._createAudio(audioBase64);
    // SCHEDULE AT READY TIME: Instead of trying to hit the original caption startTime
    // (which is often already past by the time TTS completes), schedule the dub to play
    // shortly after it's READY (translation+TTS done). This eliminates the 2-8s lateness.
    // The ready lead exists so a fresh segment does not start mid-cue; when the
    // caption is already stale (the common live case) a 500ms lead is pure dead
    // air after the previous segment, so it collapses to 80ms.
    const now = this.video ? this.video.currentTime : 0;
    const captionTimePre = caption.startTime != null
      ? caption.startTime - (this.video?.delayed ? 0 : TimelineScheduler.AUDIO_LEAD)
      : null;
    const READY_LEAD = caption.source === 'asr' || (captionTimePre != null && captionTimePre < now) ? 0.08 : 0.5;
    let targetStart, targetEnd;
    if (caption.startTime != null) {
      // Timeline-replayed cues carry their recorded start; it is authoritative —
      // never pull them earlier just because audio happened to be ready sooner.
      const captionTime = caption.startTime - (this.video?.delayed ? 0 : TimelineScheduler.AUDIO_LEAD);
      if (this.video?.delayed || caption.fixedStart || caption.source === 'timeline') {
        targetStart = captionTime;
      } else {
        // Use the LATER of: caption's original time (for sync) OR ready time (for low latency)
        // This prefers ready-time when caption is stale, original time when fresh.
        const readyTime = now + READY_LEAD;
        targetStart = Math.max(readyTime, captionTime);
      }
      targetEnd = caption.endTime != null
        ? caption.endTime
        : targetStart + (audio.duration || caption.duration || 3);
    } else {
      targetStart = now + READY_LEAD;
      targetEnd = targetStart + (audio.duration || caption.duration || 3);
    }
    // targetEnd is in video-time. When audio follows the video rate, the
    // video-time span is the audio's content duration (unscaled).
    if (caption.source === 'asr' && caption.duration > 0) targetEnd = targetStart + caption.duration;
    // A late segment starts when its audio is ready, which can be after its
    // caption ended. Never leave an inverted window (end < start): it forces
    // maximum compression and corrupts the slot math for following segments.
    if (targetEnd < targetStart) {
      const spoken = Number.isFinite(audioDurationSeconds) && audioDurationSeconds > 0
        ? audioDurationSeconds
        : (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (caption.duration || 3));
      targetEnd = targetStart + spoken;
    }
    const baseDuration = targetEnd - targetStart;
    // Isochrony fit (research: Dubbing/isochrony-aware MT): compress audio to
    // the slot when the dub is longer than the cue window, pitch preserved.
    let fitRate = 1.0;
    const slot = (caption.endTime != null && caption.startTime != null)
      ? caption.endTime - caption.startTime
      : (Number.isFinite(audioDurationSeconds) && audioDurationSeconds > 0 ? audioDurationSeconds : 0);
    if (Number.isFinite(audioDurationSeconds) && audioDurationSeconds > 0 && slot > 0.4 && audioDurationSeconds > slot) {
      fitRate = Math.min(1.12, audioDurationSeconds / slot);
    }
    // If audio metadata isn't loaded yet, wait for it and update targetEnd.
    if (audio.readyState < 1) { // HAVE_METADATA
      audio.onloadedmetadata = () => {
        if (caption.endTime == null) {
          for (const seg of this.segments) {
            if (seg.caption.id === caption.id) {
              seg.baseDuration = audio.duration;
              seg.targetEnd = seg.targetStart + audio.duration;
            }
          }
        }
      };
    }
    // Stable segment ID for centralized scheduling (Research #4)
    const segmentId = caption.id || `seg-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    // Monotonic sequence number within this playback generation.
    const sequenceNumber = this._segmentSeq++;
    // Target language for language-switch tracking (Research #8)
    const targetLanguage = this._targetLanguage || (this.settings && this.settings.language) || 'te-IN';
    const generation = this._generation || 0;
    const segment = {
      id: segmentId,
      sequenceNumber,
      generation,
      caption,
      audio,
      targetStart,
      targetEnd,
      baseDuration,
      // Preserve the caption's original intended start time for latency tracking
      originalTargetStart: caption.startTime != null ? caption.startTime - TimelineScheduler.AUDIO_LEAD : now,
      state: 'ready',
      scheduledAt: null,
      targetLanguage,
      // Kept so a failed <audio> element can be rebuilt on retry (bounded).
      audioBase64,
      playbackRetries: 0,
      fitRate,
      audioDurationSeconds: Number.isFinite(audioDurationSeconds) ? audioDurationSeconds : NaN,
    };
    this._segmentMetrics.segmentsAdded++;
    // Pull pipeline timing from the transcript segment (committedAt and the
    // translation/TTS stage timestamps recorded by TranscriptController).
    const timings = caption && caption.timings ? caption.timings : {};
    this.logSegment(segmentId, 'added', {
      sequence_number: sequenceNumber,
      generation,
      source_start: targetStart,
      source_end: targetEnd,
      commit_time: caption && caption.committedAt != null ? caption.committedAt : null,
      translation_start: timings.translationRequestedAt,
      translation_end: timings.translationCompletedAt,
      tts_start: timings.ttsRequestedAt,
      tts_end: timings.ttsCompletedAt,
      caption_text: (caption.text || '').slice(0, 120),
      target_language: targetLanguage,
    });
    return segment;
  }

  _createAudio(base64) {
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
    const audio = new Audio(url);
    audio.preload = 'auto';
    audio.preservesPitch = true;
    audio._blobUrl = url;
    return audio;
  }

  // ---- P1-5: Invalidate segments whose caption matches a correction.
  // Matches either the scheduler segment's caption id (legacy direct path)
  // or the sourceId on a TranscriptController-derived segment (the id of the
  // content-script caption that produced it). Never touches a playing segment.
  invalidateSegmentsByCaptionId(captionId) {
    let count = 0;
    for (const seg of this.segments) {
      const cap = seg.caption || {};
      const match = cap.id === captionId || cap.sourceId === captionId || cap.sourceIds?.includes(captionId);
      if (match && (seg.state === 'ready' || seg.state === 'pending')) {
        seg.state = 'discarded';
        this._cleanupSegment(seg);
        this._segmentMetrics.segmentsDiscarded++;
        count++;
        console.log(`[AakashVani] invalidated stale segment: ${cap.id} "[redacted]"`);
      }
    }
    return count;
  }

  // ---- Fix 4: Audio lead time (300ms) to compensate for processing latency ----
  static AUDIO_LEAD = 0.3;

  // Segments arriving more than this many seconds late are skipped (stale audio).
  static LATE_AUDIO_THRESHOLD = 8.0;

  // Late segment policy (Research #5): 'drop' | 'play' | 'compress' | 'reschedule'
  // - 'drop': discard late segments (old behavior, causes gaps)
  // - 'play': play late segments immediately (may overlap)
  // - 'compress': play with time-compression (playbackRate > 1) — DISABLED: causes 1.5x speed
  // - 'reschedule': shift to play as soon as possible, queued after current segment (continuous)
  static LATE_POLICY = 'reschedule';

  // Maximum additional delay (seconds) a rescheduled late segment may introduce
  // before it is considered obsolete and dropped. Prevents unbounded catch-up.
  static MAX_RESCHEDULE_DELAY = 8.0;

  // Source-speech lateness beyond which stale queued segments are dropped
  // to resynchronise (only when newer ready speech exists).
  static RESYNC_LATENESS_SEC = 25.0;

  tick() {
    if (!this.video || this.video.paused || this.buffering) return;
    const now = this.video.currentTime;

    // ---- B3: Explicit seek detection ----
    if (this._lastVideoTime !== undefined && Math.abs(now - this._lastVideoTime) > 1.5) {
      // Large jump = seek; reset to find correct segment
      this.currentIndex = 0;
      this._lastVideoTime = now;
      this.stopTickMonitor();
      // Fall through to re-evaluate
    }
    this._lastVideoTime = now;

    // Single pass: advance past completed/discarded, play ready-at-time, discard stale
    while (this.currentIndex < this.segments.length) {
      const seg = this.segments[this.currentIndex];

      // Skip segments from stale generations (Research #6)
      if (seg.generation < this._generation) {
        if (seg.state === 'ready' || seg.state === 'playing') {
          seg.state = 'discarded';
          this._cleanupSegment(seg);
          this._segmentMetrics.segmentsDiscarded++;
          this.logSegment(seg.id, 'discarded', {
            sequence_number: seg.sequenceNumber,
            generation: seg.generation,
            drop_reason: 'stale-generation',
            caption_text: (seg.caption.text || '').slice(0, 120),
          });
          console.log(`[AakashVani] discarded stale-generation segment: "[redacted]" (gen ${seg.generation} < ${this._generation})`);
        }
        this.currentIndex++;
        continue;
      }

      // Skip completed/discarded
      if (seg.state === 'completed' || seg.state === 'discarded') {
        this.currentIndex++;
        continue;
      }

      // Skip segments that arrived too late for their target time
      if (seg.state === 'ready') {
        // Bounded-lateness resync (checked on every path, including the
        // play-now path below): in a cascade each segment waits only a few
        // seconds behind its predecessor, so per-segment lateness stays
        // small while source lateness grows without bound. Drop stale
        // segments when newer ready speech exists so playback resynchronises
        // instead of staying tens of seconds late for the whole session.
        {
          const srcLate0 = this._sourceLateness(seg, now);
          const laterReady0 = this.segments.some((s, i) => i > this.currentIndex && s.state === 'ready' && s.generation >= this._generation);
          if (srcLate0 > TimelineScheduler.RESYNC_LATENESS_SEC && laterReady0 && seg.generation >= this._generation) {
            seg.state = 'discarded';
            this._cleanupSegment(seg);
            this._segmentMetrics.segmentsDiscarded++;
            globalThis.AV_traceSafe?.('scheduler.resync-drop', { id: seg.id, srcLate: +srcLate0.toFixed(2) });
            this.logSegment(seg.id, 'discarded', {
              sequence_number: seg.sequenceNumber,
              generation: seg.generation,
              drop_reason: 'resync-drop',
              lateness_ms: srcLate0 * 1000,
              caption_text: (seg.caption.text || '').slice(0, 120),
            });
            this.currentIndex++;
            if (this.onStaleDrop) { try { this.onStaleDrop(seg); } catch (_) {} }
            continue;
          }
        }
        // Never start a second dub while one is still speaking. A late
        // segment inserted ahead of the playing one must wait for it.
        if (this.segments.some(s => s !== seg && s.state === 'playing' && s.generation >= this._generation)) {
          globalThis.AV_traceSafe?.('scheduler.wait', { id: seg.id, reason: 'other-segment-playing' });
          break;
        }
        // targetStart already includes AUDIO_LEAD (cue start - lead) —
        // do not subtract it again, or segments play early after a seek.
        const playAt = seg.targetStart;
        const lateBy = now - playAt;
        if (lateBy > TimelineScheduler.LATE_AUDIO_THRESHOLD) {
          // Apply late segment policy (Research #5)
          switch (this.latePolicy) {
            case 'play':
              // Play immediately despite being late
              console.log(`[AakashVani] late segment playing immediately (${lateBy.toFixed(1)}s late): "[redacted]"`);
              this._playSegment(this.currentIndex);
              break;
            case 'compress':
              // Play with time compression to catch up
              console.log(`[AakashVani] late segment playing with compression (${lateBy.toFixed(1)}s late): "[redacted]"`);
              this._playSegment(this.currentIndex, true);
              break;
            case 'reschedule':
              // Reschedule to play as soon as possible without advancing currentIndex,
              // so the segment is picked up on the next tick and played immediately.
              // Only reschedule if the segment is still valid (same generation,
              // not superseded) and the catch-up delay is bounded.
              const catchUpDelay = now - seg.targetStart;
              const stillValid = seg.generation === this._generation;
              if (!stillValid) {
                // Obsolete generation (seek/language switch) — drop instead.
                seg.state = 'discarded';
                this._cleanupSegment(seg);
                this._segmentMetrics.segmentsDiscarded++;
                this.logSegment(seg.id, 'discarded', {
                  sequence_number: seg.sequenceNumber,
                  generation: seg.generation,
                  drop_reason: 'obsolete-generation',
                  caption_text: (seg.caption.text || '').slice(0, 120),
                });
                this.currentIndex++;
                console.log(`[AakashVani] stale segment discarded (obsolete generation ${seg.generation} < ${this._generation}): "[redacted]"`);
                if (this.onStaleDrop) {
                  try { this.onStaleDrop(seg); } catch (_) {}
                }
                continue;
              }
              // For continuous playback: queue after currently playing/ready
              // segments to avoid overlap. The cap applies to the ACTUAL added
              // queue delay, not to how late the segment is relative to its
              // original caption time — otherwise a segment that can be queued
              // promptly is dropped just because the pipeline fell behind.
              // Only a currently playing segment can delay this one: tick()
              // stops at currentIndex, so later ready segments cannot play
              // before it. Exclude the late segment itself.
              let queueAfter = now;
              for (const s of this.segments) {
                if (s !== seg && s.state === 'playing') {
                  queueAfter = Math.max(queueAfter, this._expectedEnd(s));
                }
              }
              const queueDelay = queueAfter - now;
              if (queueDelay > TimelineScheduler.MAX_RESCHEDULE_DELAY) {
                // The queue itself is too deep — playing this would create
                // unbounded delay. Drop only in that case.
                seg.state = 'discarded';
                this._cleanupSegment(seg);
                this._segmentMetrics.segmentsDiscarded++;
                this.logSegment(seg.id, 'discarded', {
                  sequence_number: seg.sequenceNumber,
                  generation: seg.generation,
                  source_start: seg.targetStart,
                  source_end: seg.targetEnd,
                  lateness_ms: lateBy * 1000,
                  catch_up_delay_ms: catchUpDelay * 1000,
                  queue_delay_ms: queueDelay * 1000,
                  drop_reason: 'queue-too-deep',
                  segment_status: 'discarded',
                  caption_text: (seg.caption.text || '').slice(0, 120),
                });
                this.currentIndex++;
                console.log(`[AakashVani] stale segment discarded (queue delay ${queueDelay.toFixed(1)}s > max ${TimelineScheduler.MAX_RESCHEDULE_DELAY}s): "[redacted]"`);
                if (this.onStaleDrop) {
                  try { this.onStaleDrop(seg); } catch (_) {}
                }
                continue;
              }
              seg.targetStart = queueAfter;
              seg.targetEnd = seg.targetStart + (Number.isFinite(seg.audioDurationSeconds) && seg.audioDurationSeconds > 0
                ? seg.audioDurationSeconds
                : (seg.caption.duration || 3));
              console.log(`[AakashVani] late segment rescheduled (${lateBy.toFixed(1)}s late, catch-up ${catchUpDelay.toFixed(1)}s, queued after ${queueAfter.toFixed(2)}s): "[redacted]"`);
              this._segmentMetrics.segmentsRescheduled++;
              this.logSegment(seg.id, 'rescheduled', {
                sequence_number: seg.sequenceNumber,
                generation: seg.generation,
                source_start: seg.originalTargetStart,
                source_end: seg.targetEnd,
                lateness_ms: lateBy * 1000,
                catch_up_delay_ms: catchUpDelay * 1000,
                segment_status: 'rescheduled',
                caption_text: (seg.caption.text || '').slice(0, 120),
              });
              // Do NOT advance currentIndex — next tick will play this segment.
              this.startTickMonitor();
              continue;
            case 'drop':
            default:
              // Discard late segments (default behavior)
              seg.state = 'discarded';
              this._cleanupSegment(seg);
              this._segmentMetrics.segmentsDiscarded++;
              this._segmentMetrics.cueDroppedLate++;
              this.logSegment(seg.id, 'discarded', {
                sequence_number: seg.sequenceNumber,
                generation: seg.generation,
                source_start: seg.targetStart,
                source_end: seg.targetEnd,
                lateness_ms: lateBy * 1000,
                drop_reason: 'stale-late',
                segment_status: 'discarded',
                caption_text: (seg.caption.text || '').slice(0, 120),
              });
              this.currentIndex++;
              console.log(`[AakashVani] stale segment discarded (${lateBy.toFixed(1)}s late): "[redacted]"`);
              if (this.onSegmentMissed) {
                try { this.onSegmentMissed(seg); } catch (_) {}
              }
              if (this.onStaleDrop) {
                try { this.onStaleDrop(seg); } catch (_) {}
              }
              continue;
          }
        } else if (now >= playAt) {
          this._playSegment(this.currentIndex);
        } else {
          // Play time hasn't arrived yet — start periodic tick so the segment
          // plays at the correct time even if no caption/TTS event fires.
          this.startTickMonitor();
        }
        break; // Only play one at a time; next tick will advance
      }

      // Segment is playing — check for completion or stale
      if (seg.state === 'playing') {
        const audioDone = seg.audio.ended || (seg.audio.duration > 0 && seg.audio.currentTime >= seg.audio.duration);
        const videoPastEnd = now > seg.targetEnd + 1.0;

        if (audioDone) {
          this._completeSegment(seg);
          return;
        }

        if (videoPastEnd && !audioDone) {
          // Video moved past segment but audio still playing — let it finish
        }
      }

      break; // Stop at first non-advanced segment
    }

    // Stop periodic tick when no segments are pending playback
    const hasPending = this.segments.some(
      s => (s.state === 'ready' || s.state === 'playing') && s.generation >= this._generation
    );
    if (!hasPending) {
      this.stopTickMonitor();
    }
  }

  _playSegment(index, compress = false) {
    const seg = this.segments[index];
    if (seg.state !== 'ready') return;
    // Defense in depth: tick() serializes playback, but a segment inserted
    // out of order must never overlap one that is already speaking.
    if (this.segments.some(s => s !== seg && s.state === 'playing')) {
      globalThis.AV_traceSafe?.('scheduler.wait', { id: seg.id, reason: 'play-segment-blocked' });
      return;
    }
    const overlap = this.segments.filter(s => s !== seg && s.state === 'playing').length;
    seg.state = 'playing';
    seg.scheduledAt = Date.now();
    // Both remaining and duration are media seconds. Apply user speed once.
    const next = this.segments[index + 1];
    const end = this.video?.delayed && next
      ? Math.min(seg.targetEnd + 0.5, next.targetStart - 0.08)
      : next ? Math.min(seg.targetEnd, next.targetStart) : seg.targetEnd;
    const remaining = end - (this.video?.currentTime ?? seg.targetStart);
    const duration = seg.audioDurationSeconds || seg.audio.duration;
    const emphasis = seg.caption?.delivery?.emphasis || 0;
    const srcLateness = this._sourceLateness(seg, this.video?.currentTime ?? seg.targetStart);
    // For a buffered cue the next start is known. Use available silence
    // first, then allow extra pitch-preserving compression for tight turns.
    // In direct mode the cap rises with source lateness: a fixed 1.12x cap
    // cannot recover when synthesis+playback fall behind fast speech, so
    // lateness grew without bound (measured 11s -> 53s over 2 minutes).
    let maxRate;
    if (this.video?.delayed) maxRate = 1.6;
    else if (srcLateness > 20) maxRate = 1.55;
    else if (srcLateness > 10) maxRate = 1.4;
    else if (srcLateness > 4) maxRate = 1.25;
    else maxRate = 1.12;
    let correction = seg.fitRate || 1;
    if (duration > 0 && remaining > 0.4 && seg.caption?.endTime != null) {
      const ratio = duration / remaining;
      correction = ratio < 0.9 ? 1 : Math.min(maxRate, ratio);
    }
    if (compress || remaining <= 0) correction = Math.min(maxRate, Math.max(1.12, correction));
    // Slot-ratio correction alone perpetuates ~1.12x for chained rescheduled
    // segments (their slots were derived from audio durations), so it never
    // actually catches up. When source lateness is high, enforce a minimum
    // compression floor for the tier so playback genuinely gains time.
    if (!this.video?.delayed) {
      const floor = srcLateness > 20 ? 1.4 : srcLateness > 10 ? 1.28 : srcLateness > 4 ? 1.18 : 1;
      if (floor > 1) correction = Math.max(correction, Math.min(maxRate, floor));
    }
    if (this.video?.delayed && !next) correction = Math.min(correction, 1.25);
    seg.correction = Math.max(0.9, Math.min(maxRate, correction + emphasis * 0.03));
    const rate = this._currentRate * seg.correction;
    seg.effectiveRate = rate;
    seg.audio.playbackRate = rate;
    if (seg.caption?.delivery) seg.audio.volume = 0.9 + emphasis * 0.1;
    seg.audio.preservesPitch = true;
    globalThis.AV_traceSafe?.('audio.play.request', {
      id: seg.id, overlap,
      targetStart: seg.targetStart, targetEnd: seg.targetEnd,
      videoTime: this.video ? this.video.currentTime : null,
      videoVolume: this.video ? this.video.volume : null,
      prevVolume: this._prevVolume, duckLevel: this.duckLevel,
      audioVolume: seg.audio.volume, rate: seg.audio.playbackRate,
    });
    // Lower background video volume while the dub segment is speaking.
    this.duck(true);
    this._playAudio(seg);
  }

  _playAudio(seg) {
    const audio = seg.audio;
    this.syncVolume();
    let failed = false;
    const fail = () => {
      if (failed || seg.audio !== audio || seg.state !== 'playing' || this.video?.paused || this.buffering) return;
      failed = true;
      this._handlePlaybackError(seg);
    };
    audio.onended = () => { if (seg.audio === audio) this._completeSegment(seg); };
    audio.onerror = fail;
    audio.play().then(() => {
      if (!failed && seg.audio === audio && seg.state === 'playing' && seg.playedAtVideo == null) this._recordStart(seg);
    }, fail);
    this.startTickMonitor();
  }

  _recordStart(seg) {
    globalThis.AV_traceSafe?.('audio.started', {
      id: seg.id, targetStart: seg.targetStart, targetEnd: seg.targetEnd,
      videoTime: this.video ? this.video.currentTime : null,
      videoVolume: this.video ? this.video.volume : null,
      prevVolume: this._prevVolume, audioVolume: seg.audio.volume,
      audioCurrent: seg.audio.currentTime, rate: seg.audio.playbackRate,
    });
    if (this.onSegmentPlaying) {
      try { this.onSegmentPlaying(seg); } catch (_) {}
    }
    // Track playback timing for prefetch stats (Research #2)
    // Use originalTargetStart for accurate lateness relative to original video timeline
    const originalStart = seg.caption.startTime ?? seg.originalTargetStart ?? seg.targetStart;
    // True sync delta: video time vs the segment's scheduled play time.
    const playAt = seg.targetStart;
    const now = this.video ? this.video.currentTime : Date.now() / 1000;
    const latenessMs = (now - originalStart) * 1000;
    seg.scheduleErrorMs = Math.round((now - playAt) * 1000);
    if (this.onSegmentPlaybackTiming) {
      try { this.onSegmentPlaybackTiming(seg, latenessMs); } catch (_) {}
    }
    this._segmentMetrics.segmentsPlayed++;
    this._segmentMetrics.totalLatenessMs += latenessMs;
    this._segmentMetrics.latenessSamples++;
    // SyncLedger: per-cue honest record. |delta| > 250ms is a SYNC_MISS —
    // counted and reported, never silently claimed as in-sync.
    seg.deltaMs = Math.round(latenessMs);
    seg.playedAtVideo = now;
    seg.syncStatus = Math.abs(latenessMs) <= 250 ? 'exact' : 'SYNC_MISS';
    if (seg.syncStatus === 'SYNC_MISS') this._segmentMetrics.syncMisses++;
    this.logSegment(seg.id, 'played', {
      sequence_number: seg.sequenceNumber,
      generation: seg.generation,
      source_start: originalStart,
      source_end: seg.targetEnd,
      scheduled_time: playAt,
      actual_play_time: now,
      lateness_ms: latenessMs,
      segment_status: 'playing',
      caption_text: (seg.caption.text || '').slice(0, 120),
    });
  }

  // Playback succeeded: restore ducking, notify lifecycle, advance lifecycle.
  _completeSegment(seg) {
    if (seg.state !== 'playing') return;
    globalThis.AV_traceSafe?.('audio.completed', {
      id: seg.id,
      videoTime: this.video ? this.video.currentTime : null,
      videoVolume: this.video ? this.video.volume : null,
      prevVolume: this._prevVolume,
      audioCurrent: seg.audio.currentTime, audioDuration: seg.audio.duration,
    });
    seg.state = 'completed';
    try { URL.revokeObjectURL(seg.audio._blobUrl); } catch (_) {}
    seg.audioBase64 = null;
    seg.caption.audioBase64 = null;
    this._cleanupSegment(seg);
    // TranscriptController lifecycle: playing → completed
    if (this.onSegmentCompleted) {
      try { this.onSegmentCompleted(seg); } catch (_) {}
    }
    // The monitor may have stopped while nothing was pending; make sure the
    // next segment is scheduled now instead of waiting for a caption event.
    this.startTickMonitor();
    this.tick();
  }

  // Playback failed (element error or play() rejection). Retry with a freshly
  // created element from the same base64 payload, bounded at 2 retries. A
  // segment that still cannot play is discarded as FAILED — never silently
  // counted as played (previously errors were swallowed into the success path).
  _handlePlaybackError(seg) {
    if (seg.state !== 'playing') return;
    const attempt = (seg.playbackRetries || 0) + 1;
    seg.playbackRetries = attempt;
    if (attempt <= 2 && seg.audioBase64) {
      console.warn(`[AakashVani] audio playback failed (attempt ${attempt}/2) — retrying: "[redacted]"`);
      const retry = () => {
        if (seg.state !== 'playing') return; // completed/seeked meanwhile
        try {
          const fresh = this._createAudio(seg.audioBase64);
          fresh.playbackRate = this._currentRate * (seg.correction || 1);
          fresh.preservesPitch = true;
          this._cleanupSegment(seg);
          seg.audio = fresh;
          if (!this.video?.paused && !this.buffering) this._playAudio(seg);
        } catch (e) {
          console.warn('[AakashVani] retry setup failed:', e);
          this._failSegment(seg, 'retry-setup-failed');
        }
      };
      setTimeout(retry, 300);
      return;
    }
    this._failSegment(seg, 'audio-playback-failed');
  }

  _failSegment(seg, reason) {
    globalThis.AV_traceSafe?.('audio.failed', {
      id: seg.id, reason,
      videoVolume: this.video ? this.video.volume : null,
      prevVolume: this._prevVolume,
    });
    seg.state = 'discarded';
    try { URL.revokeObjectURL(seg.audio && seg.audio._blobUrl); } catch (_) {}
    this._cleanupSegment(seg);
    this.duck(false);
    this._segmentMetrics.segmentsDiscarded++;
    this.logSegment(seg.id, 'discarded', {
      sequence_number: seg.sequenceNumber,
      generation: seg.generation,
      drop_reason: reason,
      caption_text: (seg.caption && seg.caption.text || '').slice(0, 120),
    });
    console.warn(`[AakashVani] segment dropped after audio failure (${reason}): "[redacted]"`);
    if (this.onSegmentFailed) {
      try { this.onSegmentFailed(seg, reason); } catch (_) {}
    }
  }

  _cleanupSegment(seg) {
    try {
      seg.audio.onended = seg.audio.onerror = seg.audio.onloadedmetadata = null;
      seg.audio.pause();
      seg.audio.src = '';
      URL.revokeObjectURL(seg.audio._blobUrl);
    } catch (_) {}
  }

  checkDrift() {
    // B2: Disabled — playbackRate changes desync targetStart/targetEnd wall-clock times
    // Instead rely on tick() re-evaluation and segment completion detection
  }

  handleRateChange(rate) {
    if (!Number.isFinite(rate) || rate <= 0) return;
    this._currentRate = rate;
    for (const seg of this.segments) {
      if (seg.generation !== this._generation) continue;
      if (seg.state !== 'ready' && seg.state !== 'playing') continue;
      // targetEnd is video-time and does not change with rate; only the audio
      // element's playbackRate follows the video.
      if (seg.state === 'playing' && seg.audio) {
        seg.audio.playbackRate = rate * (seg.correction || 1);
      }
    }
  }

  clear() {
    if (this._monitorTimer) { clearInterval(this._monitorTimer); this._monitorTimer = null; }
    this.stopTickMonitor();
    this.duck(false);
    this.segments.forEach(s => this._cleanupSegment(s));
    this.segments = [];
    this.currentIndex = 0;
  }
}

class SyncController {
  constructor() {
    this.settings = {
    originalVolume: 0,
    mode: 'auto',
    language: 'te-IN',
    ttsBackend: 'piper',
    asrFallback: false,
    cacheWindowS: 30,
    latePolicy: 'reschedule',
    maxCacheEntries: 20,
    persistentCache: true,
  };
    this.queue = [];
    this.inflight = [];
    // Caption ids whose pipeline results must be discarded on arrival
    // (caption correction arrived while translation/TTS was in flight).
    this._cancelledIds = new Set();
    this.playing = false;
    this.video = null;
    this.prevVolume = null;
    this.LOOKAHEAD = 3;
    this._lastBanner = 0;
    this._lastErr = null;
    this._generation = 0;
    this.scheduler = new TimelineScheduler();
    this._checkpointBuffer = [];
    this._checkpointBufferMax = 10;

    // ---- Cue timeline: record each accepted caption; replay from it later ----
    this._timeline = null;
    this._timelineEnqueued = new Set();
    this._timelinePumpTimer = null;
    this._timelineReady = Promise.resolve(false);
    this._switchTimeline();

    // Audio playout node for streaming TTS (Task 4)
    this._playout = null;
    this._initPlayout();

    // Original-video ducking is driven by AudioPlayoutNode playback activity
    // (see _syncOriginalDuck). _originalDucked tracks whether we've lowered the
    // original video's volume; _drainTimer polls until the playout drains.
    this._originalDucked = false;
    this._drainTimer = null;

    // Telemetry: periodic buffer health sampling (every 5s)
    this._telemetryTimer = setInterval(() => this._sampleBufferHealth(), 5000);

    // Periodic memory cleanup (every 30s) to prevent accumulation over long sessions
    this._cleanupTimer = setInterval(() => this._periodicCleanup(), 30000);

    // Prefetch effectiveness tracking (Research #2)
    this._prefetchStats = {
      segmentsPrepared: 0,
      segmentsPlayedOnTime: 0,
      segmentsPlayedLate: 0,
      segmentsMissed: 0,
      totalBufferLeadMs: 0,
      bufferLeadSamples: 0,
    };

    // Language switching latency measurement (Research #8)
    this._languageSwitchStats = {
      currentLanguage: this.settings.language || 'te-IN',
      switchInitiatedAt: null,
      firstNewLanguageAudioAt: null,
      lastOldLanguageAudioAt: null,
      switchCount: 0,
      totalAckToFirstAudioMs: 0,
      totalFirstToLastOldMs: 0,
    };

    // Resource bounds tracking (Research #11)
    this._resourceStats = {
      maxQueueDepth: 0,
      maxInFlight: 0,
      maxSchedulerSegments: 0,
      currentQueueDepth: 0,
      currentInFlight: 0,
      currentSchedulerSegments: 0,
      underruns: 0,
      staleDrops: 0,
      cancellations: 0,
      cacheEvictions: 0,
      recoveryLatencyMs: null,
    };

    // Session-level metrics aggregation (slot error, recovery, preservation,
    // cache service ratio). Loaded as a global via manifest ordering.
    const MetricsClass = (typeof window !== 'undefined' && window.MetricsCollector)
      || (typeof MetricsCollector !== 'undefined' ? MetricsCollector : null);
    this._metrics = MetricsClass ? new MetricsClass() : null;

    // Seek recovery tracking (Task 3)
    this._seekStartTime = 0;
    this._seekMeta = null;
    this._recoveryRecorded = false;

    // Initialize scheduler's target language
      this.scheduler._targetLanguage = this.settings.language || 'te-IN';

      // ---- ContextualTranslator state ----
      this._contextTabId = null;
      this._contextVideoKey = null;

      // ---- ASR fallback state (opt-in via popup toggle; off unless enabled) ----
      this._asrActive = false;      // capture currently running
      this._asrRequestedAt = 0;     // cooldown for auto (re)activation
      this._asrFailures = 0;        // consecutive activation failures → backoff
      this._asrSeq = 0;             // monotonic ASR transcript id

      // Bounded in-memory translation and speech caches.
      this._translationCache = new Map();
      this._ttsCache = new Map();
      this._ttsDurations = new Map(); // key -> seconds (parallel to _ttsCache)
      this._cacheMax = 20;  // Reduced from 50: base64 audio ~100KB each, 20 = ~2MB vs 5MB

    this._settingsReady = false;
    this._initPromise = new Promise(resolve => {
    chrome.storage.local.get(['podcastSpeakers', 'syncBuffer', 'originalVolume', 'mode', 'language', 'ttsBackend', 'cacheWindow', 'asrFallback', 'twoVoices', 'cacheWindowS', 'latePolicy', 'maxCacheEntries', 'persistentCache'], (s) => {
      this.settings = { ...this.settings, ...s };
      this.settings.cacheWindowS = s.cacheWindow ?? s.cacheWindowS ?? 30;
      this._cacheMax = Math.max(5,Math.min(200,Number(s.maxCacheEntries) || 20));
      // Verba was removed; migrate a stale stored value to Piper.
      if (this.settings.ttsBackend === 'verba') this.settings.ttsBackend = 'piper';
      this.settings.asrFallback = !!this.settings.asrFallback;
      this.settings.persistentCache = this.settings.persistentCache !== false;
      this.scheduler.duckLevel = this.settings.originalVolume ?? 0;
      this.scheduler.cacheWindowS = this.settings.cacheWindowS ?? 30;
      this.scheduler.latePolicy = this.settings.latePolicy ?? 'reschedule';
      this._settingsReady = true;
      resolve();
      if (this.video) this._startSpeech();
    });
    });

    // Phase 2: TranscriptController for revision-aware caption pipeline
    // (Available globally when loaded via manifest content_scripts ordering.)
    if (typeof TranscriptController !== 'undefined') {
      this.transcriptController = new TranscriptController({
        config: {
          MIN_STABILITY_MS: 300,
          MAX_STABILITY_MS: 2000,
          MIN_OBSERVATIONS: 2,
          MAX_PHRASE_CHARS: 120,
          MAX_PHRASE_WAIT_MS: 1500,
          MIN_PAUSE_CHARS: 40,
          STALE_CAPTION_MS: 5000,
          ASR_FALLBACK_MS: 8000,
        },
      });

      // ContextualTranslator for conversational translation with bounded context
      if (typeof ContextualTranslator !== 'undefined') {
        this.contextualTranslator = new ContextualTranslator();
      }

      // Wire TranscriptController callbacks
      this.transcriptController.onHealthChange = (health) => {
        this._onCaptionHealthChange(health);
      };
      this.transcriptController.onError = (error) => {
        console.warn('[AakashVani] transcript error:', error);
      };

      // TranscriptController lifecycle: playing → completed when audio ends.
      // scheduler segments carry the enqueued Segment object as .caption.
      this.scheduler.onSegmentCompleted = (schedSeg) => {
        const id = schedSeg && schedSeg.caption && schedSeg.caption.id;
        if (id && this.transcriptController) {
          this.transcriptController.markCompleted(id);
          this._metrics?.recordWordsHeard((schedSeg.caption.text.match(/\S+/g) || []).length);
        }
      };
      // TranscriptController lifecycle: queued → playing when audio starts.
      this.scheduler.onSegmentPlaying = (schedSeg) => {
        const id = schedSeg && schedSeg.caption && schedSeg.caption.id;
        if (id && this.transcriptController) {
          this.transcriptController.markPlaying(id, this.scheduler.video?.currentTime);
        }
      };
      // Track playback timing for prefetch effectiveness (Research #2)
      this.scheduler.onSegmentPlaybackTiming = (schedSeg, latenessMs) => {
        if (latenessMs <= 100) {  // Within 100ms of target = on time
          this._prefetchStats.segmentsPlayedOnTime++;
        } else {
          this._prefetchStats.segmentsPlayedLate++;
        }
        // Session metrics: slot error distribution + words actually heard.
        if (this._metrics) {
          this._metrics.recordSegmentPlayed({ latenessMs, generation: schedSeg.generation });

        }
        // Track language switch timing (Research #8)
        const segLang = schedSeg.targetLanguage;
        if (segLang && this._languageSwitchStats.switchInitiatedAt) {
          if (segLang === this._languageSwitchStats.currentLanguage && !this._languageSwitchStats.firstNewLanguageAudioAt) {
            this._languageSwitchStats.firstNewLanguageAudioAt = Date.now();
            const ackToFirstMs = this._languageSwitchStats.firstNewLanguageAudioAt - this._languageSwitchStats.switchInitiatedAt;
            this._languageSwitchStats.totalAckToFirstAudioMs += ackToFirstMs;
            console.log(`[AakashVani] First new-language audio: ${segLang} (${ackToFirstMs}ms after switch)`);
          } else if (segLang !== this._languageSwitchStats.currentLanguage) {
            this._languageSwitchStats.lastOldLanguageAudioAt = Date.now();
            // If we have both first new and last old, calculate transition time
            if (this._languageSwitchStats.firstNewLanguageAudioAt) {
              const firstToLastMs = this._languageSwitchStats.lastOldLanguageAudioAt - this._languageSwitchStats.firstNewLanguageAudioAt;
              this._languageSwitchStats.totalFirstToLastOldMs += firstToLastMs;
              console.log(`[AakashVani] Language transition complete: ${firstToLastMs}ms from first new to last old`);
              // Reset for next switch
              this._languageSwitchStats.switchInitiatedAt = null;
              this._languageSwitchStats.firstNewLanguageAudioAt = null;
              this._languageSwitchStats.lastOldLanguageAudioAt = null;
            }
          }
        }
        // Task 3: Recovery latency measurement - record time from seek to first new-gen segment playback
        if (this._seekStartTime && !this._recoveryRecorded) {
          // Only measure recovery for segments in the current generation (post-seek)
          if (schedSeg.generation === this._generation) {
            const recoveryMs = Date.now() - this._seekStartTime;
            this._resourceStats.recoveryLatencyMs = recoveryMs;
            this._metrics?.recordSeekRecovery(recoveryMs);
            this._recoveryRecorded = true;
            console.log(`[AakashVani] seek recovery: ${recoveryMs}ms (${this._seekMeta?.direction || 'unknown'} ${this._seekMeta?.distance?.toFixed(1) || '?'}s)`);
            this._seekStartTime = 0;
            this._seekMeta = null;
          }
        }
      };
      // Track missed segments (Research #2)
      this.scheduler.onSegmentMissed = (schedSeg) => {
        this._prefetchStats.segmentsMissed++;
      };
      // Track stale drops (Research #11)
      this.scheduler.onStaleDrop = (schedSeg) => {
        this._resourceStats.staleDrops++;
      };
      // Audio that failed playback (after bounded retries): mark the transcript
      // segment failed so it is not treated as spoken. Never counts as played.
      this.scheduler.onSegmentFailed = (schedSeg, reason) => {
        const id = schedSeg && schedSeg.caption && schedSeg.caption.id;
        if (id && this.transcriptController) {
          try { this.transcriptController.markFailed(id, reason || 'audio-playback-failed'); } catch (_) {}
        }
      };
      // Segments committed by the transcript commit timer (no new caption
      // arrived, but pending text reached its stability deadline).
      this.transcriptController.onTimerCommit = (segments) => {
        if (!Array.isArray(segments)) return;
        if (!this._currentVideo()) return;
        for (const seg of segments) this._recordAndEnqueue(seg);
      };
      const assembler = this.transcriptController.utteranceAssembler;
      if (assembler) assembler.getVideoTime = () => this.scheduler.video?.currentTime || 0;
      this.transcriptController.onUtteranceReady = seg => this._commitTurn(seg);
      // Speculative translation: start translate+TTS on growth (new words observed)
      // to hide pipeline latency. Results are cached under the SAME keys the
      // commit path reads, so a committed segment whose text survived unchanged
      // gets its translation/TTS for free (cache hit instead of 1–3s network).
      // Single-flight: at most one speculative request is in flight, so first
      // watch warms the pipeline without drowning the local CPU-bound backend.
      this._speculativeInFlight = false;
      this.transcriptController.onSpeculativeTranslate = async (text, caption) => {
        if (this.contextualTranslator || this.settings.podcastSpeakers) return;
        if (caption?.source !== 'dom' || caption?.delivery?.alternate) return;
        if (!text || !caption) return;
        if (this._speculativeInFlight) return; // one in flight at a time
        this._speculativeInFlight = true;
        const backend = this.settings.ttsBackend || 'piper';

        const lang = this.settings.language || 'te-IN';
        const mode = this.settings.mode || 'auto';

        const tCacheKey = `${text}|${lang}|${mode}`;
        if (this._translationCache.has(tCacheKey)) { this._speculativeInFlight = false; return; } // already warm

        try {
          // Translate
          const translateRes = await chrome.runtime.sendMessage({
            type: 'TRANSLATE', text, language: lang, mode
          });
          if (!translateRes || !translateRes.ok || !translateRes.translated) return;
          const translated = translateRes.translated;

          // Cache under the exact key the commit path reads (${rawText}|${lang}|${mode}).
          if (this._translationCache.size >= this._cacheMax) {
            const firstKey = this._translationCache.keys().next().value;
            this._translationCache.delete(firstKey);
            this._resourceStats.cacheEvictions++;
          }
          this._translationCache.set(tCacheKey, translated);

          // TTS (non-streaming), keyed exactly as the commit path looks it up.
          const ttsCacheKey = `${translated}|${lang}|${backend}`;
          if (this._ttsCache.has(ttsCacheKey)) { this._speculativeInFlight = false; return; }
          const ttsRes = await chrome.runtime.sendMessage({
            type: 'TTS_ONLY', text: translated, language: lang, backend
          });
          if (!ttsRes || !ttsRes.ok || !ttsRes.audio) return;

          if (this._ttsCache.size >= this._cacheMax) {
            const firstKey = this._ttsCache.keys().next().value;
            this._ttsCache.delete(firstKey);
            this._ttsDurations.delete(firstKey);
            this._resourceStats.cacheEvictions++;
          }
          this._ttsCache.set(ttsCacheKey, ttsRes.audio);
          console.log(`[AakashVani] speculative TTS cached for: [redacted]`);
        } catch (e) {
          console.warn('[AakashVani] speculative translate failed:', e.message);
        } finally {
          this._speculativeInFlight = false;
        }
      };
    } else {
      this.transcriptController = null;
    }

    chrome.storage.onChanged.addListener((ch) => {
      if (ch.engineUrl || ch.cloudFallback) {
        this._translationCache.clear();
        this._ttsCache.clear();
        this._ttsDurations.clear();
        this._translationProvider = null;
      }
      if (ch.podcastSpeakers) {
        this.settings.podcastSpeakers = !!ch.podcastSpeakers.newValue;
        this.flush();
        this._startSpeech();
      }
      if (ch.syncBuffer) {
        this.settings.syncBuffer = Number(ch.syncBuffer.newValue);
        this._bufferFailed = false;
        this.flush();
        this._startSpeech();
      }
      if (ch.originalVolume) {
        this.settings.originalVolume = ch.originalVolume.newValue ?? 0;
        this.scheduler.duckLevel = this.settings.originalVolume;
        if (this.scheduler._prevVolume !== null) this.scheduler.duck(true);
      }
      if (ch.mode) {
        this.settings.mode = ch.mode.newValue;
        if (this._timeline && this.settings.mode === 'off') this._timeline.enabled = false;
        this.flush();
        if (this.settings.mode !== 'off') this._startSpeech();
      }
      if (ch.language) {
        const newLanguage = ch.language.newValue;
        const oldLanguage = this.settings.language;
        // No-op on identical writes — never tear down playback for a non-switch.
        if (newLanguage && newLanguage !== oldLanguage) {
          // Track language switch timing (Research #8)
          this._languageSwitchStats.switchInitiatedAt = Date.now();
          this._languageSwitchStats.currentLanguage = newLanguage;
          this._languageSwitchStats.firstNewLanguageAudioAt = null;
          this._languageSwitchStats.lastOldLanguageAudioAt = null;
          this._languageSwitchStats.switchCount++;
          console.log(`[AakashVani] Language switch initiated: ${oldLanguage} → ${newLanguage}`);
          // Update the live setting FIRST: processLine() reads settings.language
          // for every translation/TTS request, so without this the pipeline keeps
          // synthesizing the old language even though the popup changed.
          this.settings.language = newLanguage;
          this.transcriptController?.utteranceAssembler?.setGeneration(this.transcriptController.generation);
          this._generation++;
          this.scheduler.setGeneration(this._generation);
          this.scheduler.invalidateStaleGenerations(this._generation);
          // Update scheduler's target language for new segments
          this.scheduler._targetLanguage = newLanguage;
          // Checkpoint buffer is language-specific; drop it. Translation/TTS
          // caches are keyed by language+backend, so they stay valid — keeping
          // them makes switching back free and avoids re-synthesizing common phrases.
          this._checkpointBuffer = [];
          this._timelineEnqueued.clear();
          this.queue = this.queue.filter(c=>c.source !== "timeline");
          this.scheduler.duck(false);
          // Clear conversational context on language change (Phase 2)
          if (this.contextualTranslator) {
            this.contextualTranslator.clearContext();
          }
          console.log('[AakashVani] Language changed — segment invalidation only; language-keyed caches retained');
          // Warm the translator + TTS checkpoint for the new language so the
          // first caption after the switch doesn't pay the cold-start cost.
          if (this.settings.podcastSpeakers) {
            this.flush();
            this._startSpeech();
          }
          this._warmLanguage(newLanguage);
        }
      }
      if (ch.ttsBackend) {
        // C6: Provider switch — update setting and clear TTS cache so stale
        // audio from the previous provider is never reused.
        const prev = this.settings.ttsBackend;
        // Verba was removed; never route to it even if a stale value arrives.
        this.settings.ttsBackend = ch.ttsBackend.newValue === 'verba' ? 'piper' : ch.ttsBackend.newValue;
        this._ttsCache.clear();
        this._ttsDurations.clear();
        this.flush();
        this._startSpeech();
        console.log(
          `[AakashVani] TTS backend switched: ${prev} → ${this.settings.ttsBackend} — TTS cache cleared`
        );
      }
      if (ch.twoVoices) this.settings.twoVoices = !!ch.twoVoices.newValue;
      if (ch.asrFallback !== undefined) {
        const prev = this.settings.asrFallback;
        this.settings.asrFallback = !!ch.asrFallback.newValue;
        // Turning the toggle off must also stop any active capture
        if (this.settings.asrFallback) this._startSpeech();
        if (prev === true && this.settings.asrFallback === false) {
          this._deactivateAsr('setting-disabled');
        }
      }
      if (ch.cacheWindow) ch.cacheWindowS = ch.cacheWindow;
      if (ch.cacheWindowS !== undefined) {
        this.settings.cacheWindowS = Math.max(0, Math.min(300, ch.cacheWindowS.newValue | 0));
        this.scheduler.cacheWindowS = this.settings.cacheWindowS;
        console.log(`[AakashVani] Cache window set to ${this.settings.cacheWindowS}s`);
      }
      if (ch.latePolicy !== undefined) {
        const validPolicies = ['drop', 'play', 'compress', 'reschedule'];
        const policy = ch.latePolicy.newValue;
        if (validPolicies.includes(policy)) {
          this.settings.latePolicy = policy;
          this.scheduler.latePolicy = policy;
          console.log(`[AakashVani] Late policy set to ${policy}`);
        }
      }
      if (ch.maxCacheEntries !== undefined) {
        this.settings.maxCacheEntries = Math.max(5, Math.min(200, ch.maxCacheEntries.newValue | 0));
        this._cacheMax = this.settings.maxCacheEntries;
        console.log(`[AakashVani] Max cache entries set to ${this.settings.maxCacheEntries}`);
      }
      if (ch.clearReplayAt && typeof indexedDB !== 'undefined') {
        for (const db of ['AakashVaniCache','aakashvani_timeline','aakashvani_timeline_v2']) {
          indexedDB.deleteDatabase(db);
        }
      }
      if (ch.persistentCache || ch.clearReplayAt || ch.mode?.oldValue === 'off') {
        if (ch.persistentCache) this.settings.persistentCache = !!ch.persistentCache.newValue;
        if (this._timeline) {
          this._timeline.enabled = false;
          this._timeline = new CueTimeline();
          this._timelineReady = this._timeline.init();
          this.flush();
          this._startSpeech();
        }
        console.log(`[AakashVani] Persistent cache ${this.settings.persistentCache ? 'enabled' : 'disabled'}`);
      }
    });

    // C1: Listen for checkpoint progress from service worker — auto-retry when ready.
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg.type === 'CHECKPOINT_PROGRESS' && msg.lang === this.settings.language && msg.status === 'ready') {
        console.log('[AakashVani] Checkpoint ready for', msg.lang, '— retrying buffered captions');
        this.retryCheckpointBuffer();
      }
      // Streaming TTS playback (chunks arrive from service worker)
      if (msg.type === 'TTS_STREAM_CHUNK') {
        this._playStreamingTtsChunk(msg);
      }
      if (msg.type === 'TTS_STREAM_END') {
        this._finalizeStreamingTts(msg);
      }
    });
  }

  // Initialize AudioPlayoutNode for streaming TTS (Task 4)
  _initPlayout() {
    if (typeof AudioPlayoutNode !== 'undefined') {
      this._playout = new AudioPlayoutNode();
      console.log('[AakashVani] AudioPlayoutNode initialized for streaming TTS');
    } else {
      console.warn('[AakashVani] AudioPlayoutNode not available — streaming TTS will not work');
    }
  }

  // Telemetry: sample buffer health and fetch playout advice from backend
  async _sampleBufferHealth() {
    if (this.settings.mode === 'off' || !this._playout || !this._originalDucked) return;

    const jitterBuffer = this._playout.getJitterBuffer();
    const state = jitterBuffer.getState();

    // Get P50 latencies from resource stats (tracking translation/TTS pipeline)
    const translationMsP50 = this._getP50Latency('translation');
    const ttsMsP50 = this._getP50Latency('tts');

    // Track underruns (buffer depth drops to 0)
    // We infer underruns from jitterBuffer state transitions
    const depth = state.depth;
    const lateMs = this._resourceStats.recoveryLatencyMs || 0;

    const payload = {
      depth,
      underruns: this._resourceStats.underruns,
      translation_ms_p50: translationMsP50,
      tts_ms_p50: ttsMsP50,
      late_ms: lateMs,
    };

    try {
      const resp = await fetch('http://127.0.0.1:8000/api/v1/telemetry/buffer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (resp.ok) {
        const advice = await resp.json();
        this._playout.setMaxScaling(advice.scaling_factor);
        this._playout.setCushion(advice.cushion_chunks);
        console.log(`[AakashVani] Telemetry advice applied: scaling=${advice.scaling_factor.toFixed(3)}, cushion=${advice.cushion_chunks}`);
      } else {
        console.warn('[AakashVani] Telemetry request failed:', resp.status);
      }
    } catch (e) {
      // Backend may not be running; silently ignore
      console.debug('[AakashVani] Telemetry request error:', e.message);
    }
  }

  // Helper to compute P50 latency from segment log
  _getP50Latency(stage) {
    const logs = this.scheduler.segmentLog || [];
    const stageKey = stage === 'translation' ? 'translation_end' : 'tts_end';
    const startKey = stage === 'translation' ? 'translation_start' : 'tts_start';

    const latencies = logs
      .filter(e => e[stageKey] && e[startKey])
      .map(e => e[stageKey] - e[startKey])
      .filter(v => v > 0)
      .sort((a, b) => a - b);

    if (latencies.length === 0) return 0;
    return latencies[Math.floor(latencies.length * 0.5)];
  }

  _switchTimeline() {
    if (typeof CueTimeline === 'undefined') return;
    const previous = this._timeline;
    if (previous?.videoKey === CueTimeline.currentKey()) return;
    if (previous) {
      this._lastSeekWasBackward = false;
      if (!this._navigating) this.flush();
      this._cancelledIds.clear();
      this.inflight = [];
      this._timelineReady.then(() => previous.close()).catch(e => console.warn(e));
    }
    const timeline = this._timeline = new CueTimeline();
    this._timelineReady = timeline.init();
  }

  beginNavigation() {
    this._navigating = true;
    this._lastSeekWasBackward = false;
    this._bufferFailed = false;
    this._sourceWarning = false;
    this.flush();
  }

  _currentVideo() {
    return !this._inAd && !this._navigating && (!this._timeline ||
      (this._timeline.videoKey && this._timeline.videoKey === CueTimeline.currentKey()));
  }

  timelineOwnsCaptions() {
    if (!this._timeline || !this.video || !this._currentVideo() || this.settings.mode === 'off') return false;
    const now = this.video.currentTime;
    return this.scheduler.segments.some(seg =>
      seg.caption.source === 'timeline' &&
      ['ready','playing','completed'].includes(seg.state) &&
      seg.caption.startTime <= now && now < seg.caption.endTime);
  }

  _startTimelinePump() {
    if (this._timelinePumpTimer) return;
    this._timelinePumpTimer = setInterval(() => this._timelinePump(), 500);
    if (typeof this._timelinePumpTimer.unref === 'function') this._timelinePumpTimer.unref();
    this._timelinePump();
  }

  // Enqueue upcoming timeline cues (synthesis pipelines ahead of the playhead,
  // bounded) so replay playback starts cues at their recorded times.
  _timelinePump() {
    if (!this._settingsReady || !this._timeline || !this._currentVideo() || !this.video || this.settings.mode === 'off') return;
    const now = this.video.currentTime || 0;
    const HORIZON = now + 60;
    const cues = this._timeline.replay;
    let queued = 0;
    for (let i = 0; i < cues.length && queued < 4; i++) {
      const c = cues[i];
      if (c.end <= now) continue;         // past (flush handles re-adds)
      if (c.start > HORIZON) break;            // too far ahead — next pass
      const key = `${c.start.toFixed(2)}|${c.text}`;
      if (this._timelineEnqueued.has(key)) continue;
      if (this.queue.length >= 6) break;       // pipeline busy — refill next tick
      this._timelineEnqueued.add(key);
      queued++;
      // Chain constraint: this dub must end by the next cue's scheduled start
      // (next cue start - AUDIO_LEAD) so serialized playback never delays it.
      const nextStart = i + 1 < cues.length ? cues[i + 1].start - TimelineScheduler.AUDIO_LEAD : null;
      const effEnd = nextStart != null ? Math.min(c.end, nextStart) : c.end;
      // Future replay text must not advance the live caption deduplicator.
      this.enqueue({
        id: `tl-${Math.round(c.start * 1000)}-${i}`,
        text: c.text,
        delivery: c.delivery,
        startTime: c.start,
        endTime: effEnd,
        duration: Math.max(0.5, effEnd - c.start),
        source: 'timeline',
        untimed: false,
        fixedStart: true,
        capturedAt: Date.now(),
      });
    }
  }

  persistTimeline() {
    if (this._timeline) return this._timeline.persistNow();
    return Promise.resolve();
  }

  attach(videoEl) {
    this._switchTimeline();
    this._navigating = false;
    if (this.video !== videoEl || this._speechVideoUrl !== globalThis.location?.href) {
      this._speechVideoUrl = globalThis.location?.href;
      this._deactivateAsr('video-change');
      this._translationProvider = null;
      this._profiles = [];
      this._lastRealCaption = 0;
      this._lastCaptionAt = this._speechPassStarted = Date.now();
    }
    this.video = videoEl;
    if ((this._buffer && this._buffer.input !== videoEl) || (this._speaker && this._speaker.video !== videoEl)) this.flush();
    if (!this._buffer) this.scheduler.setVideo(videoEl);
    this.scheduler.handleRateChange(videoEl.playbackRate || 1);
    if (this._settingsReady) this._startSpeech();
    // Always start the pump; it idles until the timeline finishes loading.
    if (this._timeline) this._startTimelinePump();
  }

  _closeBuffer() {
    if (!this._buffer) return;
    globalThis.AV_traceSafe?.('buffer.close', {
      status: this._buffer.status,
      outVolume: this._buffer.output?.volume,
      inVolume: this._buffer.input?.volume,
      playerVolume: this.video ? this.video.volume : null,
    });
    const previous = this._buffer;
    this._buffer = null;
    this.scheduler._sourceDelaySec = 0;
    this.scheduler.duck(false);
    previous.close();
    this.scheduler.setVideo(this.video);
  }

  _ensureBuffer() {
    const v = this.video;
    const seconds = Number(this.settings.syncBuffer);
    if (this._buffer || this._bufferFailed || ![4,8,12].includes(seconds) ||
        !v || v.paused || v.seeking || v.readyState < 2 || v.playbackRate !== 1 ||
        typeof VideoBuffer === 'undefined') return;
    // Transfer the user's volume, not the attenuated direct-playback level.
    this.scheduler.duck(false);
    globalThis.AV_traceSafe?.('buffer.open', {
      seconds, playerVolume: v.volume, pendingSegments: this.scheduler.segments.length,
    });
    this._buffer = new VideoBuffer(this, seconds);
    this.scheduler._sourceDelaySec = seconds;
    try { this._buffer.start(); } catch { this._buffer.fail(); }
  }

  _startSpeech() {
    if (!this._settingsReady || this.settings.mode === 'off' || !this.video || !this._currentVideo()) return;
    // Warm translator + voice models once per language/backend on attach so
    // the first caption does not pay the multi-second cold load alone.
    const warmKey = `${this.settings.language}|${this.settings.ttsBackend || 'piper'}`;
    if (this._warmedKey !== warmKey) {
      this._warmedKey = warmKey;
      this._warmLanguage(this.settings.language);
    }
    this._ensureBuffer();
    if (!this.video.paused && this.settings.podcastSpeakers && !this._speaker &&
        this.settings.ttsBackend === 'piper' && typeof SpeakerTracker !== 'undefined' &&
        ['te-IN','hi-IN'].includes(this.settings.language) && !this._speakerFailed) {
      const fail = () => {
        if (this._speaker !== tracker) return;
        this._speakerFailed = true;
        this._speaker = null;
        tracker.stop();
        this.showBanner('Speaker matching unavailable. Continuing with one voice.');
      };
      const tracker = this._speaker = new SpeakerTracker(this.video, fail);
      const shared = this._buffer?.stream || this._capture?.stream;
      tracker.start(shared).then(r => { if (!r.ok) fail(); });
      chrome.runtime.sendMessage({type:'PING_ENGINE'}).then(r => {
        if (this._speaker !== tracker) return;
        if (!r?.speakerAvailable || !r.secondVoices?.[this.settings.language]) return fail();
        tracker.voice = r.secondVoices[this.settings.language];
      }).catch(fail);
    }
    if (Date.now() - (this._lastRealCaption || 0) < 2500) return;
    if (!this.video.paused && this.settings.asrFallback && !this.timelineOwnsCaptions()) {
      this._maybeActivateAsr('play');
    }
  }

  enqueue(caption) {
    if (!caption) return;
    if (this.settings.mode === 'off') return;
    const text = typeof caption === 'string' ? caption.trim() : (caption.text || '').trim();
    if (!text) return;
    const MAX_QUEUE = 12;
    // Dedup by caption ID (stable) not by text
    const cid = caption.id || '';
    const isDuplicate = this.queue.some(q => (q.id || '') === cid) ||
      this.inflight.some(p => p._aakashCid === cid) ||
      this.scheduler.segments.some(s => (s.caption.id || '') === cid && (s.state === 'ready' || s.state === 'playing' || s.state === 'pending' || s.state === 'completed'));
    if (isDuplicate) {
      globalThis.AV_traceSafe?.('pipeline.duplicate', { id: cid, text: text.slice(0, 160) });
      return;
    }
    globalThis.AV_traceSafe?.('pipeline.enqueue', { id: cid, source: caption.source, text: text.slice(0, 160) });
    if (this.queue.length >= MAX_QUEUE) {
      console.warn(`[AakashVani] queue full (${MAX_QUEUE}) — dropping oldest committed segment`);
      this.queue.shift();
      this._dropped = (this._dropped || 0) + 1;
      this._resourceStats.staleDrops++;
    }
    this.queue.push(caption);
    // Track resource usage (Research #11)
    this._updateResourceStats();
    // Don't pump TTS while video is paused — avoids generating dubs that would
    // burst into playback all at once on resume. Pumping resumes in resumeDubbed().
    if (!this.video || !this.video.paused || this._buffer) {
      this.pumpPipeline();
    }
    this.scheduler.tick();
  }

  _updateResourceStats() {
    const rs = this._resourceStats;
    rs.currentQueueDepth = this.queue.length;
    rs.currentInFlight = this.inflight.length;
    rs.currentSchedulerSegments = this.scheduler.segments.filter(s => s.state !== 'completed' && s.state !== 'discarded').length;
    rs.maxQueueDepth = Math.max(rs.maxQueueDepth, rs.currentQueueDepth);
    rs.maxInFlight = Math.max(rs.maxInFlight, rs.currentInFlight);
    rs.maxSchedulerSegments = Math.max(rs.maxSchedulerSegments, rs.currentSchedulerSegments);
  }

  // Phase 2: Ingest a caption through the revision-aware transcript pipeline.
  // Accepts a caption object (from content.js) with id, text, startTime, etc.
  // Returns segments ready for translation+TTS, or null if waiting for stability.
  ingestCaption(caption) {
    if (!this._settingsReady || !this._currentVideo()) return null;
    if (this.settings.mode === 'off') return null;
    // If TranscriptController is not available (e.g. test sandbox), fall back
    // to direct enqueue.
    if (!this.transcriptController) {
      this.enqueue(caption);
      return [caption];
    }

    const source = caption.source || 'texttrack';
    if (source !== 'asr' && (source !== 'timeline' || caption.startTime <= this.video?.currentTime + 1)) {
      this._lastRealCaption = this._lastCaptionAt = Date.now();
      this._deactivateAsr('captions-recovered');
    }
    const videoTime = caption.startTime != null ? caption.startTime : null;

    const cap = this.transcriptController.ingestCaption(caption, source, videoTime);
    if (!cap) return null;

    let segments = this.transcriptController.reconcile(cap);
    // Timeline and recognized phrases carry final text with nothing to wait for:
    // force-commit instead of waiting out the stability window, so replay is
    // sample-aligned to the video instead of 0.3–4 s behind.
    if ((!segments || segments.length === 0) && ['timeline', 'asr'].includes(caption.source)) {
      const pendingText = (this.transcriptController.uncommitted || '').trim();
      if (pendingText) {
        segments = this.transcriptController.forceCommit(cap, caption.source);
      }
    }
    if (!segments || segments.length === 0) return null;

    for (const segment of segments) {
      globalThis.AV_traceSafe?.('segment.commit', {
        id: segment.id, source: segment.source, reason: segment.commitReason,
        text: (segment.text || '').slice(0, 160),
        start: segment.startTime, end: segment.endTime,
      });
      this._recordAndEnqueue(segment);
    }
    return segments;
  }

  _recordAndEnqueue(segment) {
    if (!this._speaker || segment.source === 'timeline') return this._assembleTurn(segment);
    const queue = this._turnQueue ||= [];
    const lead = segment.startTime - (this.scheduler.video?.currentTime || 0);
    queue.push({segment, deadline:Date.now() + (lead > 2 ? 1750 : 240)});
    this._resolveTurns();
  }

  _resolveTurns() {
    clearTimeout(this._turnTimer);
    while (this._turnQueue?.length) {
      const {segment,deadline} = this._turnQueue[0];
      const match = this._speaker?.at(segment.startTime, segment.endTime ?? segment.startTime + 1);
      if (!match && Date.now() < deadline && this._turnQueue.length < 8) {
        this._turnTimer = setTimeout(() => this._resolveTurns(),60);
        return;
      }
      this._turnQueue.shift();
      segment.delivery = {emphasis:segment.delivery?.emphasis || 0,
        speakerId:match?.speakerId || 'A', uncertain:match?.uncertain ?? true};
      this._assembleTurn(segment);
    }
  }

  _assembleTurn(segment) {
    const assembler = this.transcriptController?.utteranceAssembler;
    if (!assembler || segment.source === 'timeline') return this._commitTurn(segment);
    assembler.ingestSegment({...segment,generation:assembler.generation});
    if (this.video?.ended) assembler.flushAll();
  }

  _commitTurn(segment) {
    if (!this._currentVideo() || this.settings.mode === 'off') return;
    if (segment.source !== 'timeline') {
      this._timeline?.record(segment.text, segment.startTime, segment.endTime, segment.source, segment.delivery);
    }
    const context = this.contextualTranslator;
    if (context) {
      context.setContext('tab', this._timeline?.videoKey || 'current', 'en-IN', this.settings.language);
      const id = segment.delivery?.speakerId || (segment.delivery?.alternate ? 'B' : 'A');
      segment._contextKey = context.getCacheKeySuffix(this.settings.language);
      segment._preparedInput = context.prepare(segment.text,id);
      context.addTurn(id,segment.text,null);
    }
    this.enqueue(segment);
  }

  // Phase 2: Caption health change handler
  _onCaptionHealthChange(health) {
    if (health.asrActive) {
      console.log('[AakashVani] caption health: ASR fallback active');
    }
    const fallbackMs = this.transcriptController ? this.transcriptController.config.ASR_FALLBACK_MS : 8000;
    if (health.staleSince && Date.now() - health.staleSince > fallbackMs) {
      console.warn('[AakashVani] captions stale — ASR fallback may be needed');
      this._maybeActivateAsr('captions-stale');
    } else if (!health.staleSince && this._asrActive && health.source === 'texttrack') {
      // Captions recovered: stop ASR to save CPU — transcript dedup prevents
      // double speech between the two sources.
      this._deactivateAsr('captions-recovered');
    }
  }

  // ---------------------------------------------------------------
  // ASR fallback coordination (opt-in only — never silent, never automatic
  // model downloads; the backend loads Whisper weights on first request).
  // ---------------------------------------------------------------

  checkSpeechFallback() {
    if (!this._currentVideo()) return;
    if (!this.settings.asrFallback || !this.video || this.video.paused || this.video.seeking) return;
    // A recorded ASR cue is also sufficient for replay. Ignore cues just
    // recorded on this pass to avoid restarting capture after each phrase.
    if (this._timeline?.range(this.video.currentTime - 1, this.video.currentTime + 1)
        .some(c => c.source !== 'asr' || c.observedAt < this._speechPassStarted)) {
      this._lastCaptionAt = Date.now();
      this._deactivateAsr('timeline');
      return;
    }
    if (Date.now() - this._lastCaptionAt > 2500) this._maybeActivateAsr('no-captions');
  }

  async _maybeActivateAsr(reason) {
    if (!this.settings.asrFallback || this.settings.mode === 'off' || this._capture) return;
    if (this._asrActive) return;                            // already running
    const now = Date.now();
    // Cooldown + failure backoff (2^n * 10 s, capped 3 min)
    const backoff = Math.min(3 * 60000, Math.pow(2, this._asrFailures) * 10000);
    if (now - this._asrRequestedAt < backoff) return;
    this._asrRequestedAt = now;
    console.log(`[AakashVani] requesting ASR fallback (${reason}) attempt=${this._asrFailures + 1}`);
    try {
      const capture = this._capture = new window.LiveSpeech(this.video,
        (text, meta) => this.ingestAsr(text, meta),
        err => this._handleAsrError(err));
      // Podcast mode explicitly targets English. Avoid an extra language
      // detection pass for every short window.
      if (this.settings.podcastSpeakers) capture.language = 'en';
      const resp = await capture.start(this._buffer?.stream || this._speaker?.stream);
      if (this._capture !== capture) return;
      if (resp && resp.ok) {
        this._asrActive = true;
        if (this.transcriptController) this.transcriptController.activateASR();
        console.log('[AakashVani] ASR fallback activated');
      } else {
        const code = resp && resp.error && resp.error.code ? resp.error.code : 'asr_unknown';
        this._handleAsrError(resp && resp.error ? resp.error : { code, message: 'ASR start failed' });
      }
    } catch (e) {
      this._handleAsrError({ code: 'asr_transport_error', message: String(e.message || e) });
    }
  }

  _deactivateAsr(reason) {
    this._dropped = (this._dropped || 0) + (this._capture?.dropped || 0);
    this._capture?.stop();
    this._capture = null;
    if (!this._asrActive) return;
    this._asrActive = false;
    this.transcriptController?.deactivateASR();
    if (reason !== 'error') this._asrRequestedAt = 0;
  }

  _handleAsrError(err) {
    const code = err && err.code ? err.code : 'asr_error';
    const message = err && err.message ? err.message : 'ASR error';
    this._asrFailures++;
    this._deactivateAsr('error');
    console.warn(`[AakashVani] ASR error (${code}): ${message}`);
    // Re-show the same error at most once per 20 s (banner timeout window).
    // The banner is UI-only: a rendering failure must never corrupt the
    // error accounting above.
    const now = Date.now();
    try {
      if (!this._lastAsrBanner || now - this._lastAsrBanner > 20000) {
        this._lastAsrBanner = now;
        this.showBanner(`ASR fallback unavailable (${code}): ${message}`);
      }
    } catch (_) {}
  }

  // ---------------------------------------------------------------
  // ASR transcript ingestion — same reconciliation path as captions.
  // Committed words are append-only, so text that captions already processed
  // is suppressed ('same' relation); new ASR-only speech commits to segments.
  // ---------------------------------------------------------------
  ingestAsr(text, meta = {}) {
    if (!text || typeof text !== 'string') return null;
    if (this.settings.mode === 'off') return null;
    if (!this.video) return null;
    if (meta.detected_language && meta.detected_language !== 'en' && meta.language_probability > 0.8) {
      if (!this._sourceWarning) this.showBanner('This version supports English speech. Choose English captions.');
      this._sourceWarning = true;
      return null;
    }
    this._asrFailures = 0;
    const parts = meta.segments?.length ? meta.segments :
      [{text, start: 0, end: meta.duration_seconds || 2}];
    const rate = meta.rate || 1;
    const origin = meta.start ?? this.video.currentTime;
    const out = [];
    const timedParts = this._speaker ? parts.flatMap(part => this._speaker.split(part,origin,rate)) : parts;
    for (const part of timedParts) {
      if (!part.text?.trim() || !(part.end > part.start)) continue;
      const segments = this.ingestCaption({
        id: 'asr-chunk-' + (++this._asrSeq),
        text: part.text.trim(),
        startTime: origin + part.start * rate,
        endTime: origin + part.end * rate,
        duration: (part.end - part.start) * rate,
        delivery: this._delivery(part),
        source: 'asr',
        capturedAt: Date.now(),
      });
      if (segments) out.push(...segments);
    }
    return out.length ? out : null;
  }

  _delivery({pitch_hz: pitch, level_db: level}) {
    if (!Number.isFinite(pitch) || !Number.isFinite(level)) return undefined;
    const profiles = this._profiles ||= [];
    if (!profiles.length) profiles.push({pitch, level});
    // Conservative two-register heuristic, not identity recognition.
    const distance = p => Math.abs(Math.log2(pitch / p.pitch));
    if (profiles.length === 1 && distance(profiles[0]) > 0.48) profiles.push({pitch, level});
    const index = profiles.length === 2 && distance(profiles[1]) < distance(profiles[0]) ? 1 : 0;
    const p = profiles[index];
    const emphasis = Math.max(-1, Math.min(1, (level - p.level) / 10));
    p.level += (level - p.level) * 0.15;
    p.pitch += (pitch - p.pitch) * 0.08;
    return {alternate: !!this.settings.twoVoices && index === 1, emphasis};
  }

  pumpPipeline() {
    while (this.inflight.length < this.LOOKAHEAD && this.queue.length > 0) {
      const caption = this.queue.shift();
      const text = typeof caption === 'string' ? caption.trim() : (caption.text || '').trim();
      const gen = this._generation;
      const p = this.processLine(caption, gen)
        .then((result) => {
          // A caption correction cancelled this in-flight work; drop the result.
          if (this._cancelledIds.has(caption.id) || (caption.sourceId && this._cancelledIds.has(caption.sourceId))) {
            this._cancelledIds.delete(caption.id);
            if (caption.sourceId) this._cancelledIds.delete(caption.sourceId);
            if (result && result.audioBase64) {
              try { const tmp = this.makeAudio(result.audioBase64); URL.revokeObjectURL(tmp.url); } catch (_) {}
            }
            return;
          }
          if (gen !== this._generation || !this._currentVideo()) {
            if (result && result.audioBase64) { try { const tmp = this.makeAudio(result.audioBase64); URL.revokeObjectURL(tmp.url); } catch (_) {} }
            return;
          }
          // Handle streaming result (Piper) - no audioBase64, plays via AudioPlayoutNode
          if (result && result.streaming) {
            // Track prefetch for streaming segments
            this._prefetchStats.segmentsPrepared++;
            if (caption.startTime != null && this.video) {
              const bufferLeadMs = (caption.startTime - this.scheduler.video.currentTime) * 1000;
              this._prefetchStats.totalBufferLeadMs += bufferLeadMs;
              this._prefetchStats.bufferLeadSamples++;
            }

            return;
          }
          // Handle non-streaming result (Sarvam, etc.) - has audioBase64 for scheduler
          if (result && result.audioBase64) {
            this.scheduler.addSegment(caption, result.audioBase64, result.durationSeconds);
            this.scheduler.tick();
            // Track prefetch: segment prepared, measure buffer lead
            this._prefetchStats.segmentsPrepared++;
            if (caption.startTime != null && this.video) {
              const bufferLeadMs = (caption.startTime - this.scheduler.video.currentTime) * 1000;
              this._prefetchStats.totalBufferLeadMs += bufferLeadMs;
              this._prefetchStats.bufferLeadSamples++;
            }

          }
        })
        .catch((e) => {
          if (gen !== this._generation) return null;
          this._dropped = (this._dropped || 0) + 1;
          const now = Date.now();
          if (!this._lastErr || this._lastErr.msg !== e.message || now - this._lastErr.t > 30000) {
            console.warn(`[AakashVani] segment failed | text=[redacted] | error:`, e.message);
            this._lastErr = { msg: e.message, t: now };
            // Tell the user the dub is struggling instead of failing silently.
            // Most common cause: the local backend is not running / crashed.
            this._maybeBackendDownBanner(e);
          }
          return null;
        })
        .finally(() => {
          this.inflight = this.inflight.filter((x) => x !== p);
          this._updateResourceStats();
          this.pumpPipeline();
        });
      p._aakashCid = caption.id || '';
      p._aakashSourceId = caption.sourceId || '';
      p._sourceIds = caption.sourceIds;
      this.inflight.push(p);
      this._updateResourceStats();
    }
  }

  // Get prefetch effectiveness stats (Research #2)
  getPrefetchStats() {
    const s = this._prefetchStats;
    const avgBufferLead = s.bufferLeadSamples > 0 ? s.totalBufferLeadMs / s.bufferLeadSamples : 0;
    const onTimeRate = s.segmentsPrepared > 0 ? (s.segmentsPlayedOnTime / s.segmentsPrepared) * 100 : 0;
    return {
      segmentsPrepared: s.segmentsPrepared,
      segmentsPlayedOnTime: s.segmentsPlayedOnTime,
      segmentsPlayedLate: s.segmentsPlayedLate,
      segmentsMissed: s.segmentsMissed,
      avgBufferLeadMs: Math.round(avgBufferLead),
      onTimeRatePercent: Math.round(onTimeRate),
    };
  }

  // Get language switch latency stats (Research #8)
  getLanguageSwitchStats() {
    const s = this._languageSwitchStats;
    const avgAckToFirst = s.switchCount > 0 ? s.totalAckToFirstAudioMs / s.switchCount : 0;
    const avgFirstToLastOld = s.switchCount > 0 ? s.totalFirstToLastOldMs / s.switchCount : 0;
    return {
      currentLanguage: s.currentLanguage,
      switchCount: s.switchCount,
      avgAckToFirstAudioMs: Math.round(avgAckToFirst),
      avgFirstToLastOldAudioMs: Math.round(avgFirstToLastOld),
      lastSwitchInitiatedAt: s.switchInitiatedAt,
      lastFirstNewLanguageAudioAt: s.firstNewLanguageAudioAt,
      lastOldLanguageAudioAt: s.lastOldLanguageAudioAt,
    };
  }

  // Get resource usage stats (Research #11)
  getResourceStats() {
    const rs = this._resourceStats;
    return {
      maxQueueDepth: rs.maxQueueDepth,
      maxInFlight: rs.maxInFlight,
      maxSchedulerSegments: rs.maxSchedulerSegments,
      currentQueueDepth: rs.currentQueueDepth,
      currentInFlight: rs.currentInFlight,
      currentSchedulerSegments: rs.currentSchedulerSegments,
      underruns: rs.underruns,
      staleDrops: rs.staleDrops,
      cancellations: rs.cancellations,
      cacheEvictions: rs.cacheEvictions,
    };
  }

  // Session-level metrics report (distributions, not means). Consumed by the
  // popup/E2E harness via the GET_METRICS_REPORT message.
  getMetricsReport() {
    const report = this._metrics ? this._metrics.getReport() : null;
    const scheduler = this.scheduler.getSegmentMetrics();
    return {
      ...(report || {}),
      timeline: {
        active: this.timelineOwnsCaptions(),
        cues: this._timeline ? this._timeline.size : 0,
        videoKey: this._timeline ? this._timeline.videoKey : null,
      },
      scheduler: {
        segmentsAdded: scheduler.segmentsAdded,
        segmentsPlayed: scheduler.segmentsPlayed,
        segmentsDiscarded: scheduler.segmentsDiscarded,
        segmentsRescheduled: scheduler.segmentsRescheduled,
        avgLatenessMs: scheduler.avgLatenessMs,
        p90LatenessMs: scheduler.p90LatenessMs,
        pendingSegments: scheduler.pendingSegments,
        queueDepth: scheduler.queueDepth,
        syncMisses: scheduler.syncMisses || 0,
        cueDroppedLate: scheduler.cueDroppedLate || 0,
        syncLedger: scheduler.syncLedger || [],
      },
      translationProvider:this._translationProvider,
      speakerCount:this._speaker?.profiles.centers.length || 0,
      speakerWindowsDropped:this._speaker?.dropped || 0,
      videoBuffer: this._buffer ? {status:this._buffer.status,
        delaySeconds:this.video.currentTime - this._buffer.clock.currentTime} : null,
      droppedPhrases: (this._dropped || 0) + (this._capture?.dropped || 0),
      generation: this._generation,
      timestamp: Date.now(),
    };
  }

  // Comprehensive end-to-end evidence report (Research #12)
  getEvidenceReport() {
    const prefetch = this.getPrefetchStats();
    const langSwitch = this.getLanguageSwitchStats();
    const resources = this.getResourceStats();
    const transcriptStats = this.transcriptController ? this.transcriptController.getStats() : null;

    // Collect segment latency data from transcript controller
    let segmentLatencies = [];
    let wordLoss = 0;
    let duplicateIncidents = 0;
    let overlapIncidents = 0;

    if (this.transcriptController) {
      const segments = this.transcriptController.segments || [];
      for (const seg of segments) {
        if (seg.latency) {
          segmentLatencies.push({
            id: seg.id,
            translationMs: seg.latency.translationMs,
            ttsMs: seg.latency.ttsMs,
            totalPipelineMs: seg.latency.totalPipelineMs,
            scheduledLatenessMs: seg.latency.scheduledLatenessMs,
            bufferLeadMs: seg.latency.bufferLeadMs,
            state: seg.state,
            commitReason: seg.commitReason,
          });
        }
        if (seg.state === 'cancelled') wordLoss += seg.textLength || 0;
      }

      // Count duplicate/overlap incidents from counters
      duplicateIncidents = transcriptStats.duplicateDispatchPrevented || 0;
    }

    // Calculate latency percentiles
    const calcPercentile = (arr, p) => {
      if (!arr.length) return null;
      const sorted = [...arr].sort((a, b) => a - b);
      const idx = Math.ceil(p / 100 * sorted.length) - 1;
      return sorted[Math.max(0, idx)];
    };

    const translationLatencies = segmentLatencies.map(s => s.translationMs).filter(v => v != null);
    const ttsLatencies = segmentLatencies.map(s => s.ttsMs).filter(v => v != null);
    const totalLatencies = segmentLatencies.map(s => s.totalPipelineMs).filter(v => v != null);
    const latenessValues = segmentLatencies.map(s => s.scheduledLatenessMs).filter(v => v != null);
    const bufferLeadValues = segmentLatencies.map(s => s.bufferLeadMs).filter(v => v != null);

    return {
      timestamp: Date.now(),
      prefetch: prefetch,
      languageSwitch: langSwitch,
      resources: resources,
      transcript: transcriptStats,
      latency: {
        translation: {
          count: translationLatencies.length,
          p50: calcPercentile(translationLatencies, 50),
          p95: calcPercentile(translationLatencies, 95),
          p99: calcPercentile(translationLatencies, 99),
        },
        tts: {
          count: ttsLatencies.length,
          p50: calcPercentile(ttsLatencies, 50),
          p95: calcPercentile(ttsLatencies, 95),
          p99: calcPercentile(ttsLatencies, 99),
        },
        totalPipeline: {
          count: totalLatencies.length,
          p50: calcPercentile(totalLatencies, 50),
          p95: calcPercentile(totalLatencies, 95),
          p99: calcPercentile(totalLatencies, 99),
        },
        scheduledLateness: {
          count: latenessValues.length,
          p50: calcPercentile(latenessValues, 50),
          p95: calcPercentile(latenessValues, 95),
          p99: calcPercentile(latenessValues, 99),
        },
        bufferLead: {
          count: bufferLeadValues.length,
          p50: calcPercentile(bufferLeadValues, 50),
          p95: calcPercentile(bufferLeadValues, 95),
          p99: calcPercentile(bufferLeadValues, 99),
        },
      },
      quality: {
        segmentsTotal: segmentLatencies.length,
        segmentsCompleted: segmentLatencies.filter(s => s.state === 'completed').length,
        segmentsCancelled: segmentLatencies.filter(s => s.state === 'cancelled').length,
        segmentsFailed: segmentLatencies.filter(s => s.state === 'failed').length,
        wordLossChars: wordLoss,
        duplicateIncidents,
        overlapIncidents,
      },
      segments: segmentLatencies,
    };
  }

  // One automatic retry for transient pipeline failures (transport flakes,
  // backend restarts, one-off TTS/translation errors). A dropped segment here
  // is heard by the user as a silently skipped phrase, so a single retry is
  // cheap insurance. Generation mismatches are NOT retried — stale work dies.
  async processLine(caption, genAtStart) {
    const gen0 = this._generation;
    try {
      return await this._processLineOnce(caption, genAtStart);
    } catch (e) {
      if (genAtStart !== undefined && genAtStart !== this._generation) return null;
      if (gen0 !== this._generation) return null;
      console.warn(`[AakashVani] pipeline attempt failed for "[redacted]" (${e.message}) — retrying once`);
      await new Promise((r) => setTimeout(r, 750));
      if (this._generation !== gen0) return null;
      try {
        return await this._processLineOnce(caption, genAtStart);
      } catch (e2) {
        throw e2;
      }
    }
  }

  async _processLineOnce(caption, genAtStart) {
    if (genAtStart !== undefined && genAtStart !== this._generation) return null;
    const settings = this.settings;
    const rawText = typeof caption === 'string' ? caption.trim() : (caption.text || '').trim();
    if (!rawText) return null;
    // Unpronounceable text (">>", "...") can never be spoken — drop it before
    // spending any network/backend call on it.
    if (!/[\p{L}\p{N}]/u.test(rawText)) {
      console.warn(`[AakashVani] dropping unpronounceable segment | text=[redacted]`);
      return null;
    }

    this._metrics?.recordWordsRequested((rawText.match(/\S+/g) || []).length);

    const lang = settings.language || 'te-IN';

    const speakerId = caption.delivery?.speakerId || (caption.delivery?.alternate ? 'B' : 'A');
    const context = this.contextualTranslator;
    context?.setContext('tab', this._timeline?.videoKey || 'current', 'en-IN', lang);
    // Snapshot in source order at dispatch, before parallel translations resolve.
    const input = caption._preparedInput || context?.prepare(rawText,speakerId) || rawText;
    const cacheKey = context
      ? JSON.stringify([input,lang,settings.mode,caption._contextKey || context.getCacheKeySuffix(lang)])
      : `${rawText}|${lang}|${settings.mode || 'auto'}`;
    const started = Date.now();
    if (caption.seq !== undefined) this.transcriptController?.markTranslating(caption.id, settings.ttsBackend);
    // C3: Check translation cache (now includes context and provider)
    const cached = this._translationCache.get(cacheKey);
    let translated = typeof cached === 'string' ? cached : cached?.text;
    if (cached?.provider) this._translationProvider = cached.provider;
    if (translated) {
      this._metrics?.recordCacheHit();
      globalThis.AV_traceSafe?.('translate.cache.hit', { text: (translated || '').slice(0, 160) });
    } else {
      this._metrics?.recordCacheMiss();
      globalThis.AV_traceSafe?.('translate.request', {
        text: input.slice(0, 160), lang, mode: settings.mode || 'auto',
      });
      let res;
      try {
        res = await chrome.runtime.sendMessage({
          type: 'TRANSLATE',
          text: input,
          language: lang,
          mode: settings.mode || 'auto',
        });
      } catch (e) {
        if (genAtStart !== undefined && genAtStart !== this._generation) return null;
        console.warn(`[AakashVani] TRANSLATE transport error:`, e.message);
        throw new Error(`translate transport: ${e.message}`);
      }
      if (genAtStart !== undefined && genAtStart !== this._generation) return null;
      if (!res) throw new Error('empty translation response');
      if (!res.ok) {
        const errMsg = res.error && res.error.message ? res.error.message : (res.error || 'translation failed');
        console.warn(`[AakashVani] TRANSLATE failed | text=[redacted] | server: ${errMsg}`);
        if (caption.seq !== undefined && this.transcriptController) {
          this.transcriptController.markFailed(caption.id, errMsg);
        }
        throw new Error(errMsg);
      }
      translated = res.translated;
      const provider = res.source || 'chrome';
      globalThis.AV_traceSafe?.('translate.result', {
        ok: true, provider, text: (translated || '').slice(0, 160),
      });
      if (!translated) throw new Error('empty translation');

      // Cache translation with context-aware key
      if (this._translationCache.size >= this._cacheMax) {
        const firstKey = this._translationCache.keys().next().value;
        this._translationCache.delete(firstKey);
        this._resourceStats.cacheEvictions++;
      }
      this._translationCache.set(cacheKey, context ? {text:translated,provider} : translated);

      this._translationProvider = provider;
    }

    if (genAtStart !== undefined && genAtStart !== this._generation) return null;
    if (!caption._preparedInput) context?.addTurn(speakerId,rawText,translated);

    // Resolve TTS backend BEFORE lifecycle marking (backend is used below for
    // both markTranslating metadata and the TTS cache key).
    const backend = this.settings.ttsBackend || 'piper';

    // Dual-engine routing:
    // Both Piper and Sarvam use the TTS_ONLY → TimelineScheduler path below.
    // Commit 2fa57b5 previously routed Piper to a streaming AudioPlayoutNode
    // FIFO, but that path had no video-time gating: multiple captions fired
    // concurrent TTS_STREAMs whose chunks interleaved in one shared buffer,
    // so two dubbed sentences played at once ("double voice"). The scheduler
    // plays one segment at a time at its synced targetStart, drops late ones,
    // and ducks the original — reusing it here fixes the overlap.

    // Lifecycle: committed → translating
    if (caption.seq !== undefined && this.transcriptController) {
      this.transcriptController.markSynthesizing(caption.id);
    }

    // Non-streaming TTS path (both Piper and Sarvam) with JitterBuffer emulation
    // C3: Check TTS cache — key includes backend/provider so Piper and Sarvam
    // audio for the same text+lang never collide.
    const voiceId = this._voiceFor(caption);
    const alternate = !settings.podcastSpeakers && !!caption.delivery?.alternate && !!settings.twoVoices;
    let ttsCacheKey = `${translated}|${lang}|${backend}` + (voiceId ? '|fec14c55:'+voiceId : '');
    // Give Piper a real target slot for every source: DOM/assembled captions
    // carry the utterance span (start..end), TextTrack/timeline carry the
    // cue duration. Fitting pace to the slot is what keeps the dub from
    // falling further behind fast speech; it used to be skipped for DOM.
    const slotSeconds = caption.endTime != null && caption.startTime != null
      ? caption.endTime - caption.startTime
      : caption.duration;
    const seconds = backend === 'piper' && lang !== 'kn-IN' &&
      slotSeconds > 0.4 && slotSeconds <= 120 ? Math.round(slotSeconds * 10) / 10 : null;
    ttsCacheKey += (seconds ? '|slot'+seconds : '') + (alternate ? '|alt1' : '');
    let audioBase64 = this._ttsCache.get(ttsCacheKey);
    let ttsDuration = this._ttsDurations.get(ttsCacheKey) || null;
    let ttsRequestId = null;
    if (audioBase64) {
      this._metrics?.recordCacheHit();
      globalThis.AV_traceSafe?.('tts.cache.hit', { text: (translated || '').slice(0, 160) });
      if (ttsDuration == null) {
        ttsDuration = _wavSecondsFromBase64(audioBase64);
        if (Number.isFinite(ttsDuration)) this._ttsDurations.set(ttsCacheKey, ttsDuration);
      }
    } else {
      this._metrics?.recordCacheMiss();
      globalThis.AV_traceSafe?.('tts.request', {
        text: (translated || '').slice(0, 160), lang, backend, seconds,
      });
      let tts;
      try {
        tts = await chrome.runtime.sendMessage({ type: 'TTS_ONLY', text: translated, language: lang, backend, alternate, seconds, voiceId });
      } catch (e) {
        if (genAtStart !== undefined && genAtStart !== this._generation) return null;
        console.warn(`[AakashVani] TTS transport error:`, e.message);
        throw new Error(`tts transport: ${e.message}`);
      }
      if (!tts) throw new Error('empty TTS response');
      if (!tts.ok) {
        const errMsg = tts.error || '';
        if (errMsg.startsWith('checkpoint_preparing:')) {
          const missingLang = errMsg.split(':')[1];
          console.warn(`[AakashVani] TTS checkpoint preparing for ${missingLang} — buffering segment`);
          if (this._checkpointBuffer.length < this._checkpointBufferMax) {
            this._checkpointBuffer.push({ caption, genAtStart, translated });
          }
          if (caption.seq !== undefined && this.transcriptController) {
            this.transcriptController.markFailed(caption.id, errMsg);
          }
          return null;
        }
        console.warn(`[AakashVani] TTS failed (${tts.error?.slice(0, 120)}) | text=[redacted]`);
        if (caption.seq !== undefined && this.transcriptController) {
          this.transcriptController.markFailed(caption.id, tts.error);
        }
        throw new Error(tts.error);
      }
      audioBase64 = tts.audio;
      // Service worker forwards the backend's duration_seconds as `duration`.
      ttsDuration = tts.duration_seconds != null ? tts.duration_seconds : tts.duration;
      if (!Number.isFinite(ttsDuration)) ttsDuration = _wavSecondsFromBase64(audioBase64);
      ttsRequestId = tts.request_id;
      globalThis.AV_traceSafe?.('tts.result', {
        ok: true, duration: Number.isFinite(ttsDuration) ? ttsDuration : null,
        bytes: audioBase64 ? audioBase64.length : 0,
      });
      // Cache TTS
      if (this._ttsCache.size >= this._cacheMax) {
        const firstKey = this._ttsCache.keys().next().value;
        this._ttsCache.delete(firstKey);
        this._ttsDurations.delete(firstKey);
        this._resourceStats.cacheEvictions++;
      }
      this._ttsCache.set(ttsCacheKey, audioBase64);
      {
        let d = Number.isFinite(ttsDuration) ? ttsDuration : NaN;
        if (!Number.isFinite(d)) d = _wavSecondsFromBase64(audioBase64);
        if (Number.isFinite(d)) this._ttsDurations.set(ttsCacheKey, d);
      }

    }

    // NOTE: Both backends' audio plays ONLY through the TimelineScheduler
    // (scheduler.addSegment below → video-synced <audio> playback, one segment
    // at a time, original ducked while speaking).
    // Do NOT also push it into AudioPlayoutNode here — AudioPlayoutNode schedules
    // pushed chunks immediately (jitterReady() is true at depth>=1), so pushing
    // AND returning audioBase64 for addSegment plays the same dub TWICE ("double voice").

    // Lifecycle: synthesizing → queued
    if (caption.seq !== undefined && this.transcriptController) {
      this.transcriptController.markQueued(caption.id, audioBase64, ttsDuration, ttsRequestId, this.scheduler.video?.currentTime);
    }

    this.transcriptController?.utteranceAssembler?.updatePipelineLatency(Date.now()-started);
    return { audioBase64, durationSeconds: ttsDuration, requestId: ttsRequestId };
  }

  // ---- P1-7: Retry buffered captions when checkpoint becomes ready ----
  _voiceFor(caption) {
    if (!this.settings.podcastSpeakers || this.settings.ttsBackend !== 'piper' ||
        caption.delivery?.speakerId !== 'B') return undefined;
    return this._speaker?.voice;
  }

  async retryCheckpointBuffer() {
    if (!this._checkpointBuffer.length) return;
    const buffer = this._checkpointBuffer.splice(0, this._checkpointBufferMax);
    for (const item of buffer) {
      if (item.genAtStart !== this._generation) continue;
      try {
        const backend = this.settings.ttsBackend || 'piper';
        const lang = this.settings.language || 'te-IN';

        // Both backends use non-streaming TTS → TimelineScheduler (see processLine).
        // (Piper previously used TTS_STREAM here, which caused the double-voice
        // overlap — routed back to the scheduler.)
        const tts = await chrome.runtime.sendMessage({ type: 'TTS_ONLY', text: item.translated, language: lang, backend, voiceId:this._voiceFor(item.caption), alternate: !this.settings.podcastSpeakers && !!item.caption.delivery?.alternate && !!this.settings.twoVoices });
        if (tts && tts.ok && item.genAtStart === this._generation) {
          const d = tts.duration_seconds != null ? tts.duration_seconds : tts.duration;
          await this.scheduler.addSegment(item.caption, tts.audio, Number.isFinite(d) ? d : _wavSecondsFromBase64(tts.audio));
          this.scheduler.tick();
          // Audio plays ONLY via the scheduler (video-synced, one-at-a-time,
          // ducks the original) — never also push into AudioPlayoutNode.
        }
      } catch (e) {
        console.warn(`[AakashVani] checkpoint buffer retry failed:`, e.message);
      }
    }
  }

  showBanner(msg) {
    let b = document.getElementById('__aakashvani_banner');
    if (!b) {
      b = document.createElement('div');
      b.id = '__aakashvani_banner';
      b.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:999999;background:#1e293b;color:#e2e8f0;border:1px solid #f59e0b;padding:12px 16px;border-radius:8px;font:13px/1.4 system-ui;max-width:560px;box-shadow:0 4px 16px rgba(0,0,0,.5);cursor:pointer;';
      b.innerHTML = '<b style="color:#f59e0b">AakashVani:</b> ';
      const span = document.createElement('span');
      b.appendChild(span);
      document.body.appendChild(b);
      b.addEventListener('click', () => b.remove());
    }
    b.querySelector('span').textContent = msg + ' (click to dismiss)';
    clearTimeout(this._bannerTimer);
    this._bannerTimer = setTimeout(() => b.remove(), 20000);
  }

  makeAudio(audioBase64) {
    const bytes = Uint8Array.from(atob(audioBase64), (c) => c.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
    const audio = new Audio(url);
    audio.preload = 'auto';
    audio.preservesPitch = true;
    audio._blobUrl = url;
    return { audio, url };
  }

  // ---- Streaming TTS playback (chunks arrive from service worker) ----
  _playStreamingTtsChunk(msg) {
    if (!this._playout) {
      console.warn('[AakashVani] AudioPlayoutNode not initialized, cannot play streaming TTS chunk');
      return;
    }

    // Convert array back to Uint8Array
    const pcm16 = new Uint8Array(msg.pcm16);
    const duration = pcm16.length / 2 / msg.channels / msg.sampleRate; // seconds

    // Push to AudioPlayoutNode (handles jitter buffering, scheduling, pop-free ramps)
    try {
      this._playout.push(pcm16, duration, msg.sampleRate, msg.channels);
    } catch (e) {
      console.error('[AakashVani] AudioPlayoutNode push failed:', e);
    }

    // Duck the original video now that dub audio is actually buffered/playing.
    this._syncOriginalDuck();
  }

  _finalizeStreamingTts(msg) {
    console.log('[AakashVani] Streaming TTS completed:', msg.chunkCount, 'chunks,', msg.totalDuration.toFixed(2), 's');
    // The playout still holds buffered chunks that must drain before we can
    // restore the original video volume — _syncOriginalDuck handles that.
    this._syncOriginalDuck();
  }

  // ---- Original-video ducking tied to AudioPlayoutNode playback ----
  // The dub plays through AudioPlayoutNode (Piper streaming). The original
  // video must be ducked exactly while the playout has audible audio, and
  // restored once it drains. Called on every chunk and on stream end.
  _syncOriginalDuck() {
    if (!this._playout) return;
    let active;
    try {
      const st = this._playout.getState();
      active = st.scheduledSources > 0 || st.jitterBuffer.depth > 0;
    } catch (_) {
      active = false;
    }

    if (active && !this._originalDucked) {
      this.scheduler.duck(true);
      this._originalDucked = true;
    } else if (!active && this._originalDucked) {
      this.scheduler.duck(false);
      this._originalDucked = false;
    }

    // Keep watching for drain while audio is still buffered/playing.
    if (active && !this._drainTimer) {
      this._drainTimer = setInterval(() => this._syncOriginalDuck(), 300);
    } else if (!active && this._drainTimer) {
      this._stopDrainWatch();
    }
  }

  _stopDrainWatch() {
    if (this._drainTimer) {
      clearInterval(this._drainTimer);
      this._drainTimer = null;
    }
  }

  // ---- P1-5: Invalidate stale TTS for a caption ID (correction arrived) ----
  // Targeted cancellation only: drops queued / in-flight / not-yet-playing
  // segments that belong to the corrected caption. Does NOT bump the
  // generation counter (that would discard the whole pipeline, including
  // unrelated speech and the segment currently playing) and NEVER interrupts
  // audio that is already playing.
  invalidateCaption(captionId) {
    const cid = captionId || '';
    if (!cid) return 0;
    let cancelled = 0;

    if (this.transcriptController?.utteranceAssembler?.cancel(cid)) cancelled++;
    if (this._turnQueue) {
      const before = this._turnQueue.length;
      this._turnQueue = this._turnQueue.filter(({segment}) => segment.id !== cid && segment.sourceId !== cid);
      cancelled += before - this._turnQueue.length;
    }
    // 1) Queued (not yet dispatched) — drop matching entries.
    const beforeQueue = this.queue.length;
    this.queue = this.queue.filter(q => (q.id || '') !== cid && q.sourceId !== cid && !q.sourceIds?.includes(cid));
    cancelled += beforeQueue - this.queue.length;

    // 2) In-flight — mark so pumpPipeline drops results on arrival.
    let inflightHit = false;
    for (const p of this.inflight) {
      if (p._aakashCid === cid || p._aakashSourceId === cid || p._sourceIds?.includes(cid)) {
        inflightHit = true;
        this._cancelledIds.add(p._aakashCid);
        break;
      }
    }
    if (inflightHit) {
      this._cancelledIds.add(cid);
      if (this._cancelledIds.size > 200) {
        this._cancelledIds.delete(this._cancelledIds.values().next().value);
      }
      cancelled++;
    }

    // 3) Scheduler — discard segments that are ready but not yet playing.
    cancelled += this.scheduler.invalidateSegmentsByCaptionId(cid);

    // 4) TranscriptController — cancel not-yet-audible segments with this
    // source id. The transcript lifecycle marks a segment 'playing' eagerly at
    // scheduler hand-off, so the authoritative "is audio actually playing"
    // signal is the scheduler's state: never cancel those.
    if (this.transcriptController && Array.isArray(this.transcriptController.segments)) {
      const audibleIds = new Set();
      for (const s of this.scheduler.segments) {
        if (s.state === 'playing' && s.caption) audibleIds.add(s.caption.id);
      }
      for (const seg of this.transcriptController.segments) {
        if (seg.id !== cid && seg.sourceId !== cid) continue;
        if (audibleIds.has(seg.id)) continue; // being heard right now — never cut it
        if (seg.state === 'committed' || seg.state === 'translating' ||
            seg.state === 'synthesizing' || seg.state === 'queued' || seg.state === 'playing') {
          if (this.transcriptController.cancelSegment(seg.id, 'caption-correction')) cancelled++;
        }
      }
    }

    // 5) Checkpoint buffer + resource accounting.
    this._checkpointBuffer = this._checkpointBuffer.filter(b => (b.caption.id || '') !== cid && b.caption.sourceId !== cid && !b.caption.sourceIds?.includes(cid));
    if (cancelled > 0) this._resourceStats.cancellations++;
    this._updateResourceStats();
    console.log(`[AakashVani] caption correction → invalidated ${cancelled} pending item(s) for ${cid}`);
    return cancelled;
  }

  // One visible banner when segments keep failing — almost always the local
  // backend is down. Rate-limited to once per 30s so it never spams.
  _maybeBackendDownBanner(e) {
    const now = Date.now();
    if (this._backendDownBannerAt && now - this._backendDownBannerAt < 30000) return;
    this._backendDownBannerAt = now;
    const msg = String((e && e.message) || e || '');
    const backendish = /fetch|network|connect|refused|ECONNREFUSED|timeout|backend|failed/i.test(msg);
    if (backendish) {
      this.showBanner('Dubbing stopped — the local backend on 127.0.0.1:8000 is not responding. Start it (see README: backend setup) and reload the page.');
    } else {
      this.showBanner(`Dubbing a line failed ([redacted]). Retrying automatically.`);
    }
  }

  tryPlayNext() {
    this.scheduler.tick();
    // drift check disabled
  }

  _startDriftMonitor() {
    // drift monitor disabled
  }

  _stopDriftMonitor() {
    if (this.scheduler._monitorTimer) { clearInterval(this.scheduler._monitorTimer); this.scheduler._monitorTimer = null; }
  }

  pauseDubbed() {
    // Pausing freezes the source clock. Keep partial speech for resume.
    const seg = this.scheduler.segments[this.scheduler.currentIndex];
    globalThis.AV_traceSafe?.('playback.pause', {
      id: seg?.id, state: seg?.state, audioPaused: seg?.audio?.paused,
      videoVolume: this.video ? this.video.volume : null,
      prevVolume: this.scheduler._prevVolume,
    });
    if (seg && seg.state === 'playing' && !seg.audio.paused) {
      try { seg.audio.pause(); } catch (_) {}
      this._stopDriftMonitor();
      this.scheduler.stopTickMonitor();
      // Keep the mix in place through waiting/resume. The player can
      // start producing audio before the 'playing' event reaches us.
      console.log('[AakashVani] dub paused (video paused)');
    }
    // Also pause AudioPlayoutNode for streaming TTS
    if (this._playout) {
      this._playout.duck(0);
    }
  }

  resumeDubbed() {
    this._startSpeech();
    if (this._buffer && (this._buffer.clock.paused || this.scheduler.buffering)) {
      this.pumpPipeline();
      return;
    }
    const seg = this.scheduler.segments[this.scheduler.currentIndex];
    globalThis.AV_traceSafe?.('playback.resume', {
      id: seg?.id, state: seg?.state, audioPaused: seg?.audio?.paused,
      videoVolume: this.video ? this.video.volume : null,
      prevVolume: this.scheduler._prevVolume,
    });
    if (seg && seg.state === 'playing' && seg.audio.paused) {
      this.scheduler.duck(true);
      this.scheduler._playAudio(seg);
      this._startDriftMonitor();
      this.scheduler.startTickMonitor();
      console.log('[AakashVani] dub resumed');
    } else {
      this.scheduler.tick();
      this.scheduler.startTickMonitor();
      this.pumpPipeline();
    }
    // Also resume AudioPlayoutNode for streaming TTS
    if (this._playout) {
      this._playout.unduck();
    }
  }

  // Task 3: Record seek metadata and start recovery timing
  recordSeek(meta) {
    this._timeline?.snapshot();
    this._seekMeta = meta;
    this._seekStartTime = Date.now();
    this._recoveryRecorded = false;
    // Track short backward seeks (rewinds within the cache window) for cache
    // preservation. Long rewinds must clear the cache like a forward seek.
    this._lastSeekWasBackward = meta.direction === 'backward'
      && (meta.distance == null || meta.distance <= this.scheduler.cacheWindowS);
    // Flush triggers generation increment in flush()
  }

  // Task 3: Flush with optional cache preservation for short backward seeks
  flush(preserveCache = false, keepCapture = false) {
    if (this._buffer) {
      if (keepCapture) {
        // Direct fallback invalidates prepared speech on the delayed clock.
        const lost = this.scheduler.segments.filter(s => s.state === 'ready' && s.playedAtVideo == null);
        this._dropped = (this._dropped || 0) + lost.length;
      }
      this._closeBuffer();
      this._lastSeekWasBackward = preserveCache = false;
    }
    if (!keepCapture) {
      this._speaker?.stop();
      this._speaker = null;
      this._speakerFailed = false;
      this._deactivateAsr('flush');
    }
    clearTimeout(this._turnTimer);
    this._turnQueue = [];
    this._lastCaptionAt = this._speechPassStarted = Date.now();
    // The timeline pump owns which cues still need scheduling; allow re-enqueue.
    if (this._timelineEnqueued) this._timelineEnqueued.clear();
    // Preserve cache window only for backward seeks (rewinds within 30s)
    const preserveCacheWindow = preserveCache || this._lastSeekWasBackward;
    this._generation++;
    this.scheduler.setGeneration(this._generation);
    this.scheduler.invalidateStaleGenerations(this._generation, preserveCacheWindow);
    this._stopDriftMonitor();
    if (!preserveCacheWindow) {
      this.scheduler.clear();
    } else {
      // Re-scan from the start so preserved segments before the old cursor can
      // replay after a rewind (tick() skips completed/discarded ones).
      this.scheduler.currentIndex = 0;
    }
    this.queue = [];
    this._checkpointBuffer = [];
    // Stop any original-video ducking tied to streaming playback.
    this._stopDrainWatch();
    if (this._originalDucked) {
      this.scheduler.duck(false);
      this._originalDucked = false;
    }
    // Short rewinds keep the cache so already-generated audio is reused instead
    // of regenerated. Only a full flush (forward seek / long rewind) clears it —
    // unless a recorded cue timeline exists for this video, in which case the
    // timeline replay depends on the TTS cache for instant re-scheduling; clearing
    // it would force full re-synthesis of every cue after any seek.
    const keepCacheForTimeline = this._timeline && this._timeline.hasTimeline();
    if (!preserveCacheWindow && !keepCacheForTimeline) {
      this._translationCache.clear();
      this._ttsCache.clear();
      this._ttsDurations.clear();
      // Clear persistent caches as well
    }
    // Clear AudioPlayoutNode (Task 4)
    if (this._playout) {
      this._playout.clear();
    }
    // Clear conversational context on flush (seek/navigation) (Phase 2)
    if (this.contextualTranslator) {
      this.contextualTranslator.clearContext();
    }
    // Re-arm periodic timers: flush stops them so a seek cannot race the old
    // generation, but telemetry/cleanup must resume for the new generation.
    if (this._cleanupTimer) { clearInterval(this._cleanupTimer); this._cleanupTimer = null; }
    if (this._telemetryTimer) { clearInterval(this._telemetryTimer); this._telemetryTimer = null; }
    this._cleanupTimer = setInterval(() => this._periodicCleanup(), 30000);
    this._telemetryTimer = setInterval(() => this._sampleBufferHealth(), 5000);
    this.playing = false;
    this.duck(false);
    this._resourceStats.cancellations++;
    this._updateResourceStats();
    // Reset transcript controller on seek/video navigation
    if (this.transcriptController) {
      this.transcriptController.reset();
    }
    // Reset seek direction flag after flush
    this._lastSeekWasBackward = false;
  }

  // Fire-and-forget warm-up of the translator + TTS checkpoint for a language.
  // The service worker single-flights per language, so repeated calls are cheap.
  _warmLanguage(language) {
    if (!language || this.settings.mode === 'off') return;
    try {
      chrome.runtime.sendMessage(
        { type: 'PREPARE_LANGUAGE', language, backend: this.settings?.ttsBackend || 'piper' },
        () => { void chrome.runtime.lastError; }
      );
    } catch (_) { /* fire and forget */ }
  }

  handleRateChange(rate) {
    if (this._buffer && rate !== 1) this.flush();
    this.scheduler.handleRateChange(rate);
    this._startSpeech();
    this.scheduler.tick();
  }

  duck(on) {
    this.scheduler.duck(on);
    // Also duck AudioPlayoutNode for streaming TTS (Task 4)
    if (this._playout) {
      this._playout.duck(on ? (this.settings.originalVolume ?? 0) / 100 : 1.0);
    }
  }

  // Periodic cleanup to prevent memory buildup over long sessions
  _periodicCleanup() {
    const now = Date.now();
    const sch = this.scheduler;
    const trim = Math.max(0, sch.currentIndex - 50);
    if (trim) {
      sch.segments.splice(0, trim).forEach(seg => sch._cleanupSegment(seg));
      sch.currentIndex -= trim;
    }
    // Trim segment log if it grows beyond half the max
    if (this.scheduler.segmentLog.length > this.scheduler._maxSegmentLog / 2) {
      this.scheduler.segmentLog = this.scheduler.segmentLog.slice(-Math.floor(this.scheduler._maxSegmentLog / 2));
    }
    // Evict old signature entries in TranscriptController (older than 5 min)
    if (this.transcriptController && this.transcriptController._recentSig) {
      for (const [sig, ts] of this.transcriptController._recentSig) {
        if (now - ts > 300000) { // 5 minutes
          this.transcriptController._recentSig.delete(sig);
        }
      }
    }
    // Clear old resource stats samples (keep last 1000)
    if (this.scheduler.segmentLog.length > 1000) {
      this.scheduler.segmentLog = this.scheduler.segmentLog.slice(-1000);
    }
    console.log('[AakashVani] periodic cleanup done');
  }
}

window.__aakashvani = new SyncController();
