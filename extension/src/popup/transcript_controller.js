// AakashVani Transcript Controller — Phase 2: Revision-aware dubbing pipeline.
//
// Responsibilities:
//   - Caption ingestion and validation (YouTube TextTrack + DOM + ASR)
//   - Revision-aware transcript reconciliation (word-level alignment)
//   - Stability-aware text commitment (committed prefix + uncommitted pending)
//   - Phrase segmentation for low-latency TTS dispatch
//   - Segment lifecycle management (observed → committed → translating → synthesizing → queued → playing → completed)
//   - Duplicate/stale/out-of-order prevention
//   - Caption health monitoring and ASR fallback coordination
//
// Architecture (all in extension process):
//   content.js → TranscriptController → UtteranceAssembler → SyncController.enqueue() → TTS → TimelineScheduler → playback
//
// The TranscriptController maintains:
//   - committedPrefix: fully committed text ready for TTS
//   - uncommitted:   text observed but not yet committed (stability window)
//   - segments:      committed phrases awaiting translation/TTS/playback
//   - lifecycle:     per-segment state machine with cancel/invalidate support
//   - utteranceAssembler: joins fragments into complete utterances per speaker

const CONFIG = {
  // Stability: how long a token must survive unchanged before commitment
  MIN_STABILITY_MS: 300,          // min time a token must be unchanged
  MAX_STABILITY_MS: 2000,         // soft max wait before forced commitment (with word gate)
  MIN_OBSERVATIONS: 2,            // min consecutive observations of same text
  // Phrase segmentation / SOV gating
  MIN_PHRASE_WORDS: 6,            // min words before a fragment without punctuation can commit
  MAX_PHRASE_CHARS: 120,          // max chars per phrase
  MAX_PHRASE_WAIT_MS: 2000,       // max wait before releasing a phrase (>= MAX_STABILITY_MS)
  MIN_PAUSE_CHARS: 40,            // min gap to treat as phrase boundary (chars)
  // Hard cap: absolute fallback (2× MAX_STABILITY_MS)
  HARD_CAP_STABILITY_MS: 4000,    // absolute max wait before forced commitment regardless of words
  // Caption health
  STALE_CAPTION_MS: 5000,         // no new caption text → consider stale
  ASR_FALLBACK_MS: 8000,          // no usable caption → trigger ASR fallback
  // Dedup
  MAX_RECENT_IDS: 200,
};

// ---------------------------------------------------------------
// Word-level diff (Myers-style, bounded cost)
// ---------------------------------------------------------------

function _tokens(text) {
  return (text || '').match(/\S+/g) || [];
}

function _normWord(word) {
  return (word || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

// Compute a word-level diff between prev and next word arrays.
// Returns { added: string[], removed: string[], common: string[] } using a
// bounded LCS (longest common subsequence) approach. O(n*m) worst case but
// bounded by MAX_DIFF_LEN to avoid quadratic blowup on long captions.
const MAX_DIFF_LEN = 300;

function wordDiff(prevWords, nextWords) {
  const n = prevWords.length;
  const m = nextWords.length;
  if (n === 0) return { added: [...nextWords], removed: [], common: [] };
  if (m === 0) return { added: [], removed: [...prevWords], common: [] };

  // Bound lengths to avoid O(n*m) explosion on very long captions
  const p = prevWords.slice(0, MAX_DIFF_LEN);
  const q = nextWords.slice(0, MAX_DIFF_LEN);
  const pn = p.length;
  const qn = q.length;

  // LCS DP table (only two rows needed for length, but we need backtrace;
  // use full table but bounded)
  const dp = [];
  for (let i = 0; i <= pn; i++) dp[i] = new Array(qn + 1).fill(0);

  for (let i = 1; i <= pn; i++) {
    for (let j = 1; j <= qn; j++) {
      if (_normWord(p[i - 1]) === _normWord(q[j - 1])) {
        dp[i][j] = dp[i - 1][j - 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
      }
    }
  }

  // Backtrace to find common, added, removed
  const common = [];
  const added = [];
  const removed = [];
  let i = pn, j = qn;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && _normWord(p[i - 1]) === _normWord(q[j - 1])) {
      common.unshift(p[i - 1]);
      i--; j--;
    } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
      added.unshift(q[j - 1]);
      j--;
    } else {
      removed.unshift(p[i - 1]);
      i--;
    }
  }

  return { added, removed, common };
}

// Length of the longest common word-prefix between two word arrays.
function _wordPrefixLen(wa, wb) {
  let len = 0;
  while (len < wa.length && len < wb.length && _normWord(wa[len]) === _normWord(wb[len])) {
    len++;
  }
  return len;
}

// Prefix length usable as a strip amount. A single-word match is a
// coincidence (the committed chain's first word recurs constantly in
// speech — e.g. a later cue starting "GenZ ..." when the first committed
// words were "GenZ kids ..."), and stripping it eats a genuinely new word.
// Windows re-showing committed text match for many words, so requiring
// >= 2 keeps the dedup behaviour without the false positive.
function _prefixStripLen(wa, wb) {
  const len = _wordPrefixLen(wa, wb);
  return len >= 2 ? len : 0;
}

// Bug 11 fix: the committed chain accumulates residual commits, so a windowed
// cue's re-shown prefix can sit at the committed chain's head (full re-show of
// the window) or its tail (sliding-window overlap). A match in an arbitrary
// MIDDLE position is not proof the words were already spoken (a common phrase
// like "the government" recurs throughout speech), so only head and tail
// anchors are honored, and a single-word match never anchors a strip.
function _recentRunAnchor(committedW, newWords) {
  const maxLen = Math.min(committedW.length, newWords.length);
  if (maxLen < 2) return 0;
  let best = 0;
  // Tail anchor: newWords starts with the LAST j words of committedW.
  for (let j = 2; j <= maxLen; j++) {
    let ok = true;
    const off = committedW.length - j;
    for (let k = 0; k < j; k++) {
      if (_normWord(committedW[off + k]) !== _normWord(newWords[k])) { ok = false; break; }
    }
    if (ok) best = Math.max(best, j);
  }
  // Head anchor: newWords starts with the FIRST j words of committedW.
  let h = 0;
  while (h < maxLen && _normWord(committedW[h]) === _normWord(newWords[h])) h++;
  if (h >= 2) best = Math.max(best, h);
  return best;
}

function _wordsEqualSeq(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (_normWord(a[i]) !== _normWord(b[i])) return false;
  }
  return true;
}

function _isPrefixWords(prefix, seq) {
  if (prefix.length > seq.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (_normWord(prefix[i]) !== _normWord(seq[i])) return false;
  }
  return true;
}

function _isSuffixWords(suffix, seq) {
  if (suffix.length > seq.length) return false;
  for (let i = 0; i < suffix.length; i++) {
    if (_normWord(suffix[i]) !== _normWord(seq[seq.length - suffix.length + i])) return false;
  }
  return true;
}

// Length of the longest common word-prefix between two strings.
function _commonPrefixLen(a, b) {
  return _wordPrefixLen(_tokens(a), _tokens(b));
}

// ---------------------------------------------------------------
// Caption validation
// ---------------------------------------------------------------

const YOUTUBE_UI_STRINGS = /^(?:subtitles?|captions?|cc|auto-generated|english \((?:auto-generated)\)|english auto[-\s]generated|click for settings|settings|audio|quality|speed|theater|full screen|exit full screen|show transcript|hide transcript|autoplay|shuffle|like|dislike|share|save|download|about|press|question mark to access)$/i;

// YouTube can render this startup notification as several caption spans.
// Remove only the notification, including when joined to the first sentence.
const CAPTION_TRACK_LABEL = /\benglish\s*(?:\([a-z -]+\)\s*)?\(\s*auto[-\s\u2010-\u2015]?generated\s*\)[\s.:,–—-]*/i;
const PLAIN_TRACK_LABEL = /\benglish\s+auto[-\s]generated\b[\s.:,–—-]*/i;
const CAPTION_SETTINGS_HINT = /(?:^|\s)click\s*(?:⚙\uFE0F?\s*)?for\s+settings\b[\s.:,–—-]*/i;
function stripCaptionNotice(value) {
  let text = (value || '').replace(/[\u200B-\u200D\uFEFF]/g, ' ').trim();
  // The player renders the settings hint before or after the track label.
  const hadHint = CAPTION_SETTINGS_HINT.test(text);
  if (hadHint) text = text.replace(CAPTION_SETTINGS_HINT, ' ').trim();

  const formatted = text.match(CAPTION_TRACK_LABEL);
  if (formatted) {
    const before = text.slice(0, formatted.index);
    const after = text.slice(formatted.index + formatted[0].length);
    // A formatted label is UI chrome at a line edge or anywhere alongside the
    // settings hint. A mid-sentence label without the hint can be real speech
    // ("... English (auto-generated) captions ...") and is preserved.
    if (hadHint || !before.trim() || !after.trim()) {
      return (before + ' ' + after).trim();
    }
    return text;
  }

  const plain = text.match(PLAIN_TRACK_LABEL);
  if (plain) {
    const before = text.slice(0, plain.index);
    const after = text.slice(plain.index + plain[0].length);
    // Plain words can be part of a real sentence; strip them only when the
    // notification's settings hint accompanied them or nothing else remains.
    if (hadHint || (!before.trim() && !after.trim())) {
      return (before + ' ' + after).trim();
    }
  }
  return text;
}

function isYouTubeUI(text) {
  const t = (text || '').trim();
  if (!t) return true;
  if (YOUTUBE_UI_STRINGS.test(t)) return true;
  // Must contain at least one letter or digit
  if (!/[\p{L}\p{N}]/u.test(t)) return true;
  return false;
}

function validateCaption(caption) {
  if (!caption) return { ok: false, reason: 'empty' };
  const text = (caption.text || '').trim();
  if (!text) return { ok: false, reason: 'empty' };
  if (isYouTubeUI(stripCaptionNotice(text))) return { ok: false, reason: 'youtube-ui' };
  if (!/[\p{L}\p{N}]/u.test(text)) return { ok: false, reason: 'no-speech-chars' };
  return { ok: true };
}

// ---------------------------------------------------------------
// TranscriptController
// ---------------------------------------------------------------

class TranscriptController {
  constructor(options = {}) {
    this.config = { ...CONFIG, ...options.config };

    // Committed transcript (safe for TTS)
    this.committedPrefix = '';       // string
    this.committedWords = [];        // word array for alignment baseline

    // Uncommitted pending text (stability window)
    this.uncommitted = '';           // string
    this.uncommittedStart = null;    // video time when uncommitted region began
    this.uncommittedFirstSeen = 0;   // Date.now() when current uncommitted text first appeared
    this.uncommittedObservations = 0; // consecutive observations of same uncommitted text
    this.uncommittedCueStart = null; // startTime of the cue that produced current uncommitted text

    // Segment lifecycle
    this.segments = [];              // array of segment objects
    this.segmentSeq = 0;             // monotonic sequence for segment IDs
    this.maxSegments = 50;

    // Caption health
    this._captionHealth = {
      source: null,           // 'texttrack' | 'dom' | 'asr' | null
      lastUpdate: 0,          // Date.now() of last usable caption
      staleSince: null,       // Date.now() when staleness began
      asrActive: false,       // whether ASR fallback is currently active
      consecutiveFailures: 0,
    };

    // Counters for observability
    this._counters = {
      captionsReceived: 0,
      captionsRejected: 0,
      wordsCommitted: 0,
      segmentsCreated: 0,
      segmentsCancelled: 0,
      segmentsPlayed: 0,
      fallbackActivations: 0,
      duplicateDispatchPrevented: 0,
      staleResponsesRejected: 0,
    };

    // Recent dispatched segment IDs (dedup)
    this._recentIds = new Set();

    // Cue-time|text signatures already dispatched — prevents duplicate dispatch
    // of the same caption observation while allowing GENUINE repeated speech
    // (same words spoken again at a later cue time) to be synthesized.
    this._recentSig = new Map();

    // Highest caption startTime whose content has been committed. A genuine
    // repeat must arrive at a strictly later cue time — re-observations of the
    // same cue (even after its text was committed incrementally) are suppressed
    // here, so the same speech is never synthesized twice.
    this._maxCommittedCueTime = null;

    // Generation counter for seek/navigation invalidation
    this.generation = 0;

    // Callbacks (set by SyncController)
    this.onSegmentReady = null;        // (segment) => Promise<void>  translate+TTS
    this.onHealthChange = null;        // (health) => void
    this.onError = null;               // (error) => void
    this.onSpeculativeTranslate = null; // (text, caption) => Promise<{audioBase64, durationSeconds}> — start translate+TTS early on growth
    this.onTimerCommit = null;         // (segments) => void — fired when the commit timer commits pending text
    this.onUtteranceReady = null;       // (utterance) => void — fired when UtteranceAssembler commits an utterance

    // UtteranceAssembler for timed fragment joining (Phase 1)
    // Initialized lazily when UtteranceAssembler is available
    this.utteranceAssembler = null;
    this._utteranceAssemblerReady = false;

    // Stability timers only exist inside reconcile(); a caption that goes
    // quiet while pending would otherwise never commit. The commit timer
    // guarantees pending text commits by MAX_STABILITY_MS (soft) or
    // HARD_CAP_STABILITY_MS (absolute) even if no further caption arrives.
    this._commitTimer = null;
    this._lastCaption = null;

    // Try to initialize UtteranceAssembler
    this._maybeInitUtteranceAssembler();
  }

  _clearCommitTimer() {
    if (this._commitTimer) {
      clearTimeout(this._commitTimer);
      this._commitTimer = null;
    }
  }

  _armCommitTimer() {
    this._clearCommitTimer();
    if (!this.uncommitted) return;
    const now = Date.now();
    const firstSeen = this.uncommittedFirstSeen || now;
    const maxAt = firstSeen + this.config.MAX_STABILITY_MS;
    const hardAt = firstSeen + this.config.HARD_CAP_STABILITY_MS;
    // Before the soft deadline: wake at the soft deadline. After it passed
    // (e.g. stability criteria not met yet): wake at the hard cap, which
    // commits unconditionally.
    const fireAt = now < maxAt ? maxAt : hardAt;
    const delay = Math.max(0, fireAt - now);
    this._commitTimer = setTimeout(() => {
      this._commitTimer = null;
      const caption = this._lastCaption || { text: this.uncommitted, startTime: null };
      const segs = this._checkStability(caption);
      if (segs && segs.length) {
        if (typeof this.onTimerCommit === 'function') {
          try { this.onTimerCommit(segs); } catch (e) {
            console.warn('[AakashVani] onTimerCommit failed:', e);
          }
        }
      } else if (this.uncommitted) {
        // Word gate not met yet — re-arm toward the hard cap.
        this._armCommitTimer();
      }
    }, delay);
    if (typeof this._commitTimer.unref === 'function') this._commitTimer.unref();
  }

  // Initialize UtteranceAssembler when available
  _maybeInitUtteranceAssembler() {
    if (this._utteranceAssemblerReady) return;
    if (typeof UtteranceAssembler !== 'undefined') {
      this.utteranceAssembler = new UtteranceAssembler();
      this.utteranceAssembler.onUtteranceReady = (utterance) => {
        if (this.onUtteranceReady) {
          try { this.onUtteranceReady(utterance); } catch (e) {
            console.warn('[AakashVani] onUtteranceReady failed:', e);
          }
        }
      };
      this._utteranceAssemblerReady = true;
    }
  }

  // ---------------------------------------------------------------
  // A. Caption ingestion and validation
  // ---------------------------------------------------------------

  ingestCaption(rawCaption, source = 'texttrack', videoTime = null) {
    this._counters.captionsReceived++;

    const validation = validateCaption(rawCaption);
    if (!validation.ok) {
      this._counters.captionsRejected++;
      globalThis.AV_traceSafe?.('transcript.reject', {
        source, reason: validation.reason,
        text: (rawCaption && rawCaption.text || '').slice(0, 160),
      });
      this._log('debug', `caption rejected: ${validation.reason}`, { source });
      return null;
    }

    const text = cleanCaptionText(rawCaption.text || '');
    const startTime = rawCaption.startTime != null ? Number(rawCaption.startTime) : videoTime;
    const endTime = rawCaption.endTime != null ? Number(rawCaption.endTime) : null;
    const duration = rawCaption.duration != null ? Number(rawCaption.duration) :
      (endTime != null && startTime != null ? endTime - startTime : null);

    const caption = {
      id: rawCaption.id || `${source}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      text,
      startTime: startTime != null && Number.isFinite(startTime) ? startTime : null,
      endTime: endTime != null && Number.isFinite(endTime) ? endTime : null,
      duration,
      source,                          // 'texttrack' | 'dom' | 'asr'
      untimed: source === 'dom' || startTime == null,
      capturedAt: Date.now(),
      observedAt: Date.now(),
      delivery: rawCaption.delivery,
      videoIdentity: rawCaption.videoId || null,
    };

    this._captionHealth.source = source;
    this._captionHealth.lastUpdate = Date.now();
    this._captionHealth.staleSince = null;

    return caption;
  }

  // ---------------------------------------------------------------
  // B. Revision-aware transcript reconciliation
  // ---------------------------------------------------------------

  // Reconcile a newly observed caption against the current committed prefix
  // and uncommitted region. Returns a list of segment objects ready for TTS
  // dispatch, or null if nothing new to commit.
  //
  // Invariants:
  //   1. committedPrefix is append-only — a later observation can never rewrite
  //      committed text (that speech was already dispatched to TTS).
  //   2. Only the "active region" (words beyond the committed word prefix) may
  //      be edited by later observations, and always as a whole (latest
  //      observation wins for the pending region).
  //   3. Re-observing the same text mutates nothing but stable-observation
  //      counters — it can never produce a duplicate segment.
  //   4. Genuinely repeated speech (identical text arriving at a later, timed
  //      TextTrack cue) IS dispatched again — once per (cueTime, text) signature.
  //   5. When a new cue arrives (different startTime), pending text from the
  //      previous cue is committed if stable, or discarded if unstable.
  reconcile(caption) {
    if (!caption) return null;
    this._lastCaption = caption;

    const { text, startTime } = caption;
    const newWords = _tokens(text);
    const committedW = this.committedWords.length ? this.committedWords : _tokens(this.committedPrefix);
    const pendingWords = _tokens(this.uncommitted);

    // Active region = words of the new observation beyond the committed prefix.
    // Strip both forward matches (index-0 prefix) and sliding-window overlaps
    // (new head matches committed tail) so windowed re-shows of already
    // committed words never re-enter the pending region (Bug 11 fix).
    // Independent final ASR windows do not carry rolling subtitle prefixes.
    // The timestamp signature below still rejects a retry of the same window.
    // A 1-word forward-prefix match only strips for same-cue growth (or
    // seeded state with no cue-time history). For a genuinely LATER timed
    // cue it is a coincidence — the committed chain's first word recurs in
    // new speech ("GenZ slang..." after "GenZ kids...") — and stripping it
    // silently deletes a spoken word (runtime fixture evidence).
    const isLaterTimedCue = this._maxCommittedCueTime != null &&
      caption.startTime != null && caption.startTime > this._maxCommittedCueTime;
    const kw = caption.source === 'asr' && caption.startTime > this._maxCommittedCueTime
      ? 0 : Math.max(isLaterTimedCue ? _prefixStripLen(committedW, newWords) : _wordPrefixLen(committedW, newWords), _recentRunAnchor(committedW, newWords));
    const residualWords = newWords.slice(kw);
    const residualText = residualWords.join(' ');

    let relation = 'new';
    let segments = [];

    // Detect cue change: if the new caption has a different startTime than the
    // cue that produced the current uncommitted text, treat it as a new cue.
    // For continuing speech (new cue, later startTime), APPEND the new cue's
    // residual words to the pending text and CONTINUE the stability timer.
    // This accumulates fragments across cues into larger phrases (Bug 12 fix).
    // For corrections (same cue ID), the relation logic below handles replace.
    // ONLY apply for TextTrack captions — DOM/ASR use video.currentTime which
    // always advances, so would trigger false cue changes on every update.
    const isTextTrack = caption.source === 'texttrack';
    const isNewCue = isTextTrack &&
      startTime != null &&
      this.uncommittedCueStart != null &&
      startTime >= this.uncommittedCueStart + 0.5; // >=500ms gap = new cue
    let didCueChangeAppend = false;
    if (isNewCue) {
      // New cue arrived: append its residual words to the pending text.
      // This accumulates fragments across sliding-window cues into larger phrases.
      // The stability timer continues (does NOT reset) so phrases can grow.
      // Compute the incremental residual: if there's already pending text from the
      // previous cue (uncommitted not empty), check if this new cue is a continuation
      // of the same speech (its text starts with all committed words AND there are
      // committed words). If so, use the original residual (computed against committedPrefix)
      // which correctly excludes committed words. But the residual may include words
      // already in uncommitted (from previous observation of this same cue), so strip them.
      // Otherwise, compute incremental residual against pending text (for genuine
      // sliding-window cues where new cue overlaps with previous cue's tail).
      let residualToAppend = residualText;
      if (this.uncommitted) {
        // residualWords is already committed-stripped. Strip any pending words
        // that overlap its head (same-cue growth or a sliding-window re-show)
        // so neither committed nor pending words are appended twice. A
        // 1-word head match strips only when it re-shows the ENTIRE pending
        // text (same-passage growth); a partial 1-word coincidence (pending
        // "GenZ kids", residual "GenZ slang") must not eat the new word.
        const pfx = _wordPrefixLen(pendingWords, residualWords);
        const overlap = Math.max(
          (pfx >= 2 || (pfx === pendingWords.length && pfx > 0)) ? pfx : 0,
          _recentRunAnchor(pendingWords, residualWords),
        );
        residualToAppend = residualWords.slice(overlap).join(' ');
      }
      // Note: a new cue sharing no words with the pending passage is still
      // APPENDED, not swapped in. YouTube's rolling captions emit consecutive
      // no-overlap cues for continuous speech (verified against live logs:
      // "1969," → "a young Christian" → "convert" …), so replacing here would
      // silently discard spoken words. The commit timer bounds how long an
      // accumulated passage can linger uncommitted.
      if (this.uncommitted && residualToAppend) {
        this.uncommitted = this.uncommitted + ' ' + residualToAppend;
      } else if (residualToAppend) {
        this.uncommitted = residualToAppend;
        this.uncommittedFirstSeen = Date.now();
        this.uncommittedObservations = 1;
      }
      // Continue stability timer - do NOT reset uncommittedFirstSeen or observations
      // The timer continues from when the pending text first appeared.
      if (isTextTrack) this.uncommittedCueStart = startTime;

      didCueChangeAppend = true;
    }

    // Relation is judged against the PENDING region (the active speech),
    // not against committed+pending as a single baseline: after a commit the
    // baseline contains window history that any new windowed cue "removes",
    // which previously churned the stability clock forever (Bug 11).
    // Skip relation logic if we did a cue-change append (already processed).
    const currentPendingWords = _tokens(this.uncommitted);
    if (!didCueChangeAppend) {
      if (_wordsEqualSeq(currentPendingWords, residualWords)) {
        // Exact repeat of the uncommitted active region — repeated observation.
        // Do NOT clear uncommitted text (Bug 1 fix); count it toward stability.
        relation = 'same';
        if (this.uncommitted) this.uncommittedObservations++;
      } else if (_isPrefixWords(currentPendingWords, residualWords)) {
        // Pure growth — append new words to pending WITHOUT resetting the
        // stability timer of words already pending.
        relation = 'growth';
        const addedText = residualWords.slice(currentPendingWords.length).join(' ');
        this.uncommitted = this.uncommitted ? this.uncommitted + ' ' + addedText : addedText;
        if (!currentPendingWords.length) {
          this.uncommittedFirstSeen = Date.now();
          if (isTextTrack) this.uncommittedCueStart = startTime;
        }
        this.uncommittedObservations = (this.uncommittedObservations || 0) + 1;
      } else if (residualWords.length && _isPrefixWords(residualWords, currentPendingWords)) {
        // Retraction — the active region shrank: keep the remaining words
        // (latest observation wins for the pending region; Bug 5 fix).
        relation = 'truncation';
        this.uncommitted = residualText;
        this.uncommittedFirstSeen = Date.now();
        this.uncommittedObservations = 1;
        if (isTextTrack) this.uncommittedCueStart = startTime;
      } else if (residualWords.length && _isSuffixWords(residualWords, currentPendingWords)) {
        // Repeated observation of the tail end of accumulated uncommitted text.
        // This happens when a cue's 2nd+ observation only contains the tail fragment
        // (e.g., accumulated "a young Christian convert", caption "convert" arrives again).
        relation = 'same';
        if (this.uncommitted) this.uncommittedObservations++;
      } else {
        // Correction/replace — the active region was edited: latest observation
        // wins for the pending region, committed text is untouched (Bug 2 fix).
        relation = 'replace';
        this.uncommitted = residualText;
        this.uncommittedFirstSeen = residualText ? Date.now() : 0;
        this.uncommittedObservations = residualText ? 1 : 0;
        this.uncommittedCueStart = isTextTrack && residualText ? startTime : null;
      }
    } else {
      // Cue change append already updated uncommitted; count as growth observation
      relation = 'growth';
      this.uncommittedObservations = (this.uncommittedObservations || 0) + 1;
    }

    // Speculative translation: start translate+TTS immediately on growth
    // (new words observed) to pipeline latency. The audio is cached and used
    // when the segment commits. If the text is later retracted/replaced, the
    // cached audio is simply not used.
    // Gate: only speculate if wordCount >= MIN_PHRASE_WORDS OR phraseBoundary exists,
    // so speculation and commitment agree on what constitutes a "complete enough" phrase.
    const speculativeWordCount = _tokens(this.uncommitted).length;
    const speculativePhraseBoundary = this._detectPhraseBoundary(this.uncommitted);
    if ((relation === 'growth' || relation === 'same') && this.onSpeculativeTranslate &&
        (speculativeWordCount >= this.config.MIN_PHRASE_WORDS || speculativePhraseBoundary)) {
      this.onSpeculativeTranslate(this.uncommitted, caption);
    }

    // Genuine repeated speech: identical text at a LATER timed TextTrack cue.
    // (DOM captions are untimed/capture-time-stamped and excluded: repeated DOM
    // polling of the same window would otherwise duplicate speech.)
    //
    // Rules:
    //   - Only a LATER cue time than the last committed cue counts as a repeat
    //     (re-observing the same cue after its text was committed is a re-poll,
    //      suppressed by the signature/cue-time rules below).
    //   - When commit-history cue time is unknown (committedPrefix seeded
    //     without a cue time, as in unit tests), allow an identical-text repeat
    //     but never a prefix re-show (Bug 2).
    //   - The (cueTime, text) signature suppresses re-observations within the
    //     same cue after the first dispatch.
    const laterCue = this._maxCommittedCueTime != null
      && caption.startTime > this._maxCommittedCueTime;
    const identicalRepeat = this._maxCommittedCueTime == null
      && _wordsEqualSeq(newWords, committedW);
    const sig = `${Math.round(caption.startTime * 2) / 2}|${text}`;
    if (relation === 'same' && !this.uncommitted && this.committedPrefix &&
        caption.startTime != null && !caption.untimed &&
        typeof caption.source === 'string' && caption.source.startsWith('texttrack') &&
        (laterCue || identicalRepeat) && !this._recentSig.has(sig)) {
      this._recentSig.set(sig, Date.now());
      this._evictSig();
      const segment = this._createSegment(text, caption, 'genuine-repeat');
      this.committedPrefix = this.committedPrefix ? this.committedPrefix + ' ' + text : text;
      this.committedWords = _tokens(this.committedPrefix).slice(-2048);
      this.committedPrefix = this.committedWords.join(" ");
      this._maxCommittedCueTime = caption.startTime;
      this._counters.wordsCommitted += newWords.length;
      this._counters.segmentsCreated++;
      segments.push(segment);

    }

    // Check stability for commitment (normal path)
    const segmentsFromStability = this._checkStability(caption);
    if (segmentsFromStability) segments.push(...segmentsFromStability);



    // Re-arm the commit timer: guarantees commitment even if this caption is
    // the last one that ever arrives (static text, speech pause).
    this._armCommitTimer();

    return segments.length > 0 ? segments : null;
  }

  // Register a (cueTime, text) signature so the same commitment is never
  // duplicated, and evict old entries beyond MAX_RECENT_IDS.
  _rememberSig(caption, text) {
    if (caption && caption.startTime != null) {
      this._recentSig.set(`${Math.round(caption.startTime * 2) / 2}|${text}`, Date.now());
      this._evictSig();
    }
  }

  _evictSig() {
    while (this._recentSig.size > this.config.MAX_RECENT_IDS) {
      this._recentSig.delete(this._recentSig.keys().next().value);
    }
  }

  // ---------------------------------------------------------------
  // C. Stability-aware commitment
  // ---------------------------------------------------------------

  // Internal helper to commit the current pending text with a given reason.
  // Returns the created segment(s) or null if nothing to commit.
  _commitPending(caption, reason) {
    const pending = this.uncommitted;
    if (!pending) return null;

    // Duplicate guard: never commit the same pending text twice at the same
    // cueTime (signature registered below at first commit). Without this, a
    // cue whose text was committed incrementally (e.g. via residual commits)
    // re-pends on later re-observations and re-triggers stability forever
    // (Bug 11 — trailing duplicate commits per cue).
    const sig = caption && caption.startTime != null ? `${Math.round(caption.startTime * 2) / 2}|${pending}` : null;
    if (sig && this._recentSig.has(sig)) return null;

    // Commit the pending text as a segment
    const segment = this._createSegment(pending, caption, reason);
    this.committedPrefix = this.committedPrefix ?
      this.committedPrefix + ' ' + pending : pending;
    this.committedWords = _tokens(this.committedPrefix).slice(-2048);
    this.committedPrefix = this.committedWords.join(" ");
    this.uncommitted = '';
    this.uncommittedObservations = 0;
    this.uncommittedFirstSeen = 0;
    this.uncommittedCueStart = null;

    // Remember (cueTime,text) so the identical commitment can never repeat
    this._rememberSig(caption, pending);

    if (caption && caption.startTime != null &&
        (this._maxCommittedCueTime == null || caption.startTime > this._maxCommittedCueTime)) {
      this._maxCommittedCueTime = caption.startTime;
    }

    this._counters.wordsCommitted += _tokens(pending).length;
    this._counters.segmentsCreated++;

    return [segment];
  }

  // Force-commit pending text (used for caption sources whose text is final,
  // e.g. replay cues read from the stored timeline — there is nothing to wait
  // for and no revision can arrive).
  forceCommit(caption, reason = 'forced') {
    if (!this.uncommitted) return null;
    return this._commitPending(caption, reason);
  }

  _checkStability(caption) {
    const now = Date.now();
    const pending = this.uncommitted;
    if (!pending) return null;

    const stableMs = now - this.uncommittedFirstSeen;
    const obsCount = this.uncommittedObservations;
    const wordCount = _tokens(pending).length;

    // Determine if pending text is stable enough to commit
    let shouldCommit = false;
    let reason = '';

    // Check for phrase boundary (punctuation or phrase end)
    const phraseBoundary = this._detectPhraseBoundary(pending);
    if (phraseBoundary) {
      shouldCommit = true;
      reason = 'phrase-boundary';
    }
    // Soft max wait deadline — release if enough words accumulated
    else if (stableMs >= this.config.MAX_STABILITY_MS && wordCount >= this.config.MIN_PHRASE_WORDS) {
      shouldCommit = true;
      reason = 'max-wait';
    }
    // Hard cap — absolute fallback regardless of word count (2× MAX_STABILITY_MS)
    else if (stableMs >= this.config.HARD_CAP_STABILITY_MS) {
      shouldCommit = true;
      reason = 'hard-cap';
    }
    // Min stability + min observations + word gate (MIN_PHRASE_WORDS = 6)
    // Short fragments without punctuation should accumulate until phrase boundary,
    // soft max-wait with word gate, or hard cap.
    else if (stableMs >= this.config.MIN_STABILITY_MS && obsCount >= this.config.MIN_OBSERVATIONS) {
      if (wordCount >= this.config.MIN_PHRASE_WORDS || phraseBoundary) {
        shouldCommit = true;
        reason = 'stable';
      }
    }

    if (!shouldCommit) return null;

    return this._commitPending(caption, reason);
  }

  _createSegment(text, sourceCaption, commitReason) {
    const seq = this.segmentSeq++;
    const id = `seg-${seq}-${Date.now().toString(36)}`;

    const now = Date.now();
    const segment = {
      id,
      seq,
      text,
      textLength: text.length,
      source: sourceCaption ? sourceCaption.source : 'unknown',
      delivery: sourceCaption?.delivery,
      sourceId: sourceCaption ? sourceCaption.id : null,
      startTime: sourceCaption && sourceCaption.startTime != null ? sourceCaption.startTime : null,
      endTime: sourceCaption && sourceCaption.endTime != null ? sourceCaption.endTime : null,
      fixedStart: sourceCaption ? sourceCaption.fixedStart : undefined,
      duration: sourceCaption && sourceCaption.duration != null ? sourceCaption.duration :
        (sourceCaption && sourceCaption.startTime != null ? 3 : null),
      estimatedStart: sourceCaption && sourceCaption.startTime != null
        ? sourceCaption.startTime
        : (sourceCaption && sourceCaption.observedAt ? sourceCaption.observedAt / 1000 : null),
      capturedAt: sourceCaption ? sourceCaption.capturedAt : now,
      committedAt: now,
      commitReason,
      state: 'committed',   // committed → translating → synthesizing → queued → playing → completed
      provider: null,       // 'piper' | 'sarvam' | null
      audioBase64: null,
      durationSeconds: null,
      requestId: null,
      error: null,
      retries: 0,
      maxRetries: 2,
      cancelled: false,
      completed: false,
      timingConfidence: sourceCaption && sourceCaption.startTime != null ? 'high' : 'estimated',
      // Latency measurement timestamps (Research #1)
      timings: {
        // Source text availability (caption observed/committed)
        sourceAvailableAt: now,
        // Translation stage
        translationRequestedAt: null,
        translationCompletedAt: null,
        // TTS stage
        ttsRequestedAt: null,
        ttsCompletedAt: null,
        // Scheduling/playback
        scheduledAt: null,
        playbackStartedAt: null,
        playbackCompletedAt: null,
      },
      // Derived latency metrics (computed on completion)
      latency: {
        translationMs: null,
        ttsMs: null,
        totalPipelineMs: null,
        scheduledLatenessMs: null,  // actual playback start - target start
        bufferLeadMs: null,         // queuedAt - targetStart (negative = ready before target)
      },
    };

    this.segments.push(segment);
    this._boundSegments();

    return segment;
  }

  _detectPhraseBoundary(text) {
    const trimmed = text.trim();
    // Ellipsis = continuation, not a boundary (ASR partial windows end
    // mid-thought with "..."). The stability/deadline paths still commit
    // such fragments eventually when no continuation arrives.
    if (/\.\.\.$/.test(trimmed) || /…$/.test(trimmed)) return false;
    // Punctuation that strongly indicates phrase end
    const endPunct = /[.!?।।…]+$/;
    if (endPunct.test(trimmed)) return true;
    // Clause boundary
    const clausePunct = /[,;:]$/;
    if (clausePunct.test(text.trim()) && text.length > this.config.MIN_PAUSE_CHARS) return true;
    return false;
  }

  _boundSegments() {
    while (this.segments.length > this.maxSegments) {
      const old = this.segments.shift();
      if (old.state === 'committed' || old.state === 'cancelled') {
        this._counters.segmentsCancelled++;
      }
    }
  }

  // ---------------------------------------------------------------
  // D. Segment lifecycle management
  // ---------------------------------------------------------------

  // Called by SyncController when a segment is dispatched for translation
  markTranslating(segmentId, provider) {
    const seg = this.segments.find(s => s.id === segmentId);
    if (!seg || seg.state !== 'committed') return false;
    if (seg.cancelled) return false;
    seg.state = 'translating';
    seg.provider = provider;
    seg.translatingAt = Date.now();
    seg.timings.translationRequestedAt = seg.translatingAt;
    return true;
  }

  markSynthesizing(segmentId) {
    const seg = this.segments.find(s => s.id === segmentId);
    if (!seg || seg.state !== 'translating') return false;
    seg.state = 'synthesizing';
    seg.synthesizingAt = Date.now();
    seg.timings.translationCompletedAt = seg.synthesizingAt;
    seg.timings.ttsRequestedAt = seg.synthesizingAt;
    return true;
  }

  markQueued(segmentId, audioBase64, durationSeconds, requestId, videoTime) {
    const seg = this.segments.find(s => s.id === segmentId);
    if (!seg || seg.state !== 'synthesizing') return false;
    if (seg.cancelled) return false;
    seg.state = 'queued';
    seg.audioBase64 = audioBase64;
    seg.durationSeconds = durationSeconds;
    seg.requestId = requestId;
    seg.queuedAt = Date.now();
    seg.timings.ttsCompletedAt = seg.queuedAt;
    // Calculate buffer lead: how early/late the segment is ready relative to target start
    if (seg.startTime != null) {
      seg.latency.bufferLeadMs = Number.isFinite(videoTime) ? (seg.startTime - videoTime) * 1000 : null;
    }
    return true;
  }

  markPlaying(segmentId, videoTime) {
    const seg = this.segments.find(s => s.id === segmentId);
    if (!seg || seg.state !== 'queued') return false;
    seg.state = 'playing';
    seg.playingAt = Date.now();
    seg.timings.scheduledAt = seg.playingAt;
    seg.timings.playbackStartedAt = seg.playingAt;
    // Calculate scheduled lateness: actual playback start vs target start
    if (seg.startTime != null) {
      seg.latency.scheduledLatenessMs = Number.isFinite(videoTime) ? (videoTime - seg.startTime) * 1000 : null;
    }
    return true;
  }

  markCompleted(segmentId) {
    const seg = this.segments.find(s => s.id === segmentId);
    if (!seg) return false;
    seg.state = 'completed';
    seg.completedAt = Date.now();
    seg.timings.playbackCompletedAt = seg.completedAt;
    // Calculate derived latency metrics
    if (seg.timings.translationRequestedAt && seg.timings.translationCompletedAt) {
      seg.latency.translationMs = seg.timings.translationCompletedAt - seg.timings.translationRequestedAt;
    }
    if (seg.timings.ttsRequestedAt && seg.timings.ttsCompletedAt) {
      seg.latency.ttsMs = seg.timings.ttsCompletedAt - seg.timings.ttsRequestedAt;
    }
    if (seg.timings.translationRequestedAt && seg.timings.ttsCompletedAt) {
      seg.latency.totalPipelineMs = seg.timings.ttsCompletedAt - seg.timings.translationRequestedAt;
    }
    this._counters.segmentsPlayed++;
    return true;
  }

  cancelSegment(segmentId, reason = 'cancelled') {
    const seg = this.segments.find(s => s.id === segmentId);
    if (!seg) return false;
    if (seg.state === 'completed' || seg.state === 'cancelled') return false;
    seg.state = 'cancelled';
    seg.cancelReason = reason;
    seg.cancelledAt = Date.now();
    this._counters.segmentsCancelled++;
    return true;
  }

  markFailed(segmentId, error) {
    const seg = this.segments.find(s => s.id === segmentId);
    if (!seg) return false;
    seg.state = 'failed';
    seg.error = error;
    seg.failedAt = Date.now();
    return true;
  }

  // Get segments ready for playback (queued, not cancelled)
  getReadySegments() {
    return this.segments.filter(s => s.state === 'queued' && !s.cancelled);
  }

  // Get segment by ID
  getSegment(segmentId) {
    return this.segments.find(s => s.id === segmentId);
  }

  // Invalidate all pending (non-playing) segments for a caption correction
  invalidatePending(segmentIds) {
    for (const id of segmentIds) {
      this.cancelSegment(id, 'caption-correction');
    }
  }

  // ---------------------------------------------------------------
  // Caption health monitoring (for ASR fallback)
  // ---------------------------------------------------------------

  markCaptionHealthy(source) {
    this._captionHealth.source = source;
    this._captionHealth.lastUpdate = Date.now();
    this._captionHealth.staleSince = null;
    this._captionHealth.asrActive = false;
    this._captionHealth.consecutiveFailures = 0;
    this._notifyHealthChange();
  }

  markCaptionUnhealthy(reason) {
    this._captionHealth.consecutiveFailures++;
    if (!this._captionHealth.staleSince) {
      this._captionHealth.staleSince = Date.now();
    }
    this._notifyHealthChange();
  }

  activateASR() {
    this._captionHealth.asrActive = true;
    this._counters.fallbackActivations++;
    this._notifyHealthChange();
  }

  deactivateASR() {
    this._captionHealth.asrActive = false;
    this._notifyHealthChange();
  }

  isCaptionStale() {
    const now = Date.now();
    if (this._captionHealth.staleSince &&
        now - this._captionHealth.staleSince > this.config.ASR_FALLBACK_MS) {
      return true;
    }
    return false;
  }

  isCaptionDelayed() {
    const now = Date.now();
    return now - this._captionHealth.lastUpdate > this.config.STALE_CAPTION_MS;
  }

  _notifyHealthChange() {
    if (this.onHealthChange) {
      this.onHealthChange({ ...this._captionHealth });
    }
  }

  // ---------------------------------------------------------------
  // Observability
  // ---------------------------------------------------------------

  _log(level, msg, data = {}) {
    if (level === 'debug') {
      console.log(`[AakashVani:transcript] ${msg}`, data);
    } else if (level === 'warn') {
      console.warn(`[AakashVani:transcript] ${msg}`, data);
    }
  }

  getStats() {
    return {
      ...this._counters,
      committedWords: this.committedWords.length,
      uncommittedChars: this.uncommitted.length,
      pendingSegments: this.segments.filter(s => s.state === 'committed' || s.state === 'translating' || s.state === 'synthesizing' || s.state === 'queued').length,
      captionHealth: { ...this._captionHealth },
    };
  }

  // Get segment latency data for evidence report (Research #12)
  getSegmentLatencies() {
    return this.segments
      .filter(s => s.latency)
      .map(s => ({
        id: s.id,
        text: s.text,
        textLength: s.textLength,
        state: s.state,
        commitReason: s.commitReason,
        provider: s.provider,
        timings: s.timings,
        latency: s.latency,
      }));
  }

  getConfig() {
    return { ...this.config };
  }

  // Reset all state for seek/video navigation. Clears committed prefix,
  // uncommitted text, and all non-playing segments.
  reset() {
    this._clearCommitTimer();
    this.committedPrefix = '';
    this.committedWords = [];
    this.uncommitted = '';
    this.uncommittedStart = null;
    this.uncommittedFirstSeen = 0;
    this.uncommittedObservations = 0;
    this.uncommittedCueStart = null;
    // Increment generation for seek/navigation invalidation
    this.generation = (this.generation || 0) + 1;
    // Cancel all non-playing segments
    for (const seg of this.segments) {
      if (seg.state !== 'playing' && seg.state !== 'completed') {
        seg.state = 'cancelled';
        seg.cancelReason = 'seek';
        seg.cancelledAt = Date.now();
        this._counters.segmentsCancelled++;
      }
    }
    this.segments = this.segments.filter(s => s.state === 'playing' || s.state === 'completed');
    this._recentIds.clear();
    this._recentSig.clear();
    this._maxCommittedCueTime = null;
    this._captionHealth.staleSince = null;
    // Reset UtteranceAssembler
    if (this.utteranceAssembler) {
      this.utteranceAssembler.setGeneration(this.generation);
    }
    this._notifyHealthChange();
  }
}

// YouTube includes non-speech annotations such as [Music], (applause), and
// musical-note glyphs in caption text. Strip them so TTS never speaks them.
const NON_SPEECH_ANNOTATION = /\[[^\]]*(?:music|music playing|song|singing|humming|applause|clapping|applause|cheering|cheers?|laugh\w*|laughter|chuckl\w*|giggl\w*|audience|crowd|booing|gasps?|sighs?|groans?|applause|inaudible|unintelligible|cross-?talk|background noise|silence|sound effect|sound|tone|bell|ringing|foreign|speaking foreign language|speaking in a foreign language|foreign language)[^\]]*\]|\([^)]*(?:music|music playing|song|singing|humming|applause|clapping|applause|cheering|cheers?|laugh\w*|laughter|chuckl\w*|giggl\w*|audience|crowd|booing|gasps?|sighs?|groans?|applause|inaudible|unintelligible|cross-?talk|background noise|silence|sound effect|sound|tone|bell|ringing|foreign|speaking foreign language|speaking in a foreign language|foreign language)[^)]*\)/gi;
function cleanCaptionText(text) {
  return stripCaptionNotice(text)
    .replace(NON_SPEECH_ANNOTATION, ' ')
    .replace(/[♪♫♬♩]+/g, ' ')
    .replace(/[\u200B-\u200D\uFEFF]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Attach to window for Chrome extension MV3 (no module system in content scripts).
// Guarded so the Node-style module.exports line never executes in the browser,
// which would throw "Uncaught ReferenceError: module is not defined".
if (typeof window !== 'undefined') {
  window.TranscriptController = TranscriptController;
  window.AV_CONFIG = CONFIG;
  window.AV_validateCaption = validateCaption;
  window.AV_wordDiff = wordDiff;
  window.AV_stripCaptionNotice = stripCaptionNotice;
  window.AV_cleanCaptionText = cleanCaptionText;
}

// CommonJS export for test harnesses that require() this file directly.
// Only reachable outside a browser (no `window`), so it cannot conflict with
// the window attachment above or trigger the ReferenceError in extension pages.
if (typeof module !== 'undefined' && module.exports && typeof window === 'undefined') {
  module.exports = { TranscriptController, CONFIG, validateCaption, wordDiff, cleanCaptionText };
}
