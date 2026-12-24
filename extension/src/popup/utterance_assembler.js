// One pending turn per playback session. Source revision reconciliation runs
// upstream. All three commit paths (timer, force, normal) enter here once.
class UtteranceAssembler {
  constructor(options = {}) {
    this.generation = 0;
    this.pipelineLatencyMs = 2500;
    this.getVideoTime = options.getVideoTime || (() => 0);
    // Live caption fragments commit roughly one per phrase (~2-2.5s of
    // speech apart in runtime traces). Holding only ~300ms — the old
    // behaviour once playback fell behind — flushed every fragment alone,
    // which multiplied per-fragment silence/TTS overhead and let lateness
    // grow without bound. Hold for the next fragment instead, but flush
    // complete sentences immediately and cap the total hold.
    this.holdMs = options.holdMs ?? 3400;
    this.maxHoldMs = options.maxHoldMs ?? 9000;
    this.maxSpanSec = options.maxSpanSec ?? 4.5;
  }

  setGeneration(gen) {
    clearTimeout(this.timer);
    this.pending = null;
    this.generation = gen;
  }

  updatePipelineLatency(ms) {
    if (ms > 0 && ms < 15000) this.pipelineLatencyMs = 0.7*this.pipelineLatencyMs + 0.3*ms;
  }

  ingestSegment(seg) {
    if (!seg?.text || (seg.generation != null && seg.generation !== this.generation)) return;
    const speakerId = seg.delivery?.speakerId || seg.speakerId || (seg.delivery?.alternate ? 'B' : 'A');
    let prev = this.pending;
    if (prev?.ids.includes(seg.id)) return;
    if (prev && (prev.speakerId !== speakerId || prev.source !== seg.source ||
        seg.startTime - prev.endTime > 0.48 || seg.startTime < prev.startTime ||
        prev.text.length + seg.text.length > 260)) {
      this.flushAll('turn');
      prev = null;
    }
    if (!prev) {
      this.pending = {...seg, ids:[seg.id], sourceIds:[seg.sourceId].filter(Boolean), speakerId, generation:this.generation, since:Date.now(), lastAt:Date.now()};
    } else {
      let words = seg.text.trim().split(/\s+/);
      // Only remove repeated text at an overlapping revision of the same cue.
      if (seg.sourceId && seg.sourceId === prev.sourceId && seg.startTime < prev.endTime) {
        const before = prev.text.split(/\s+/);
        for (let k = Math.min(before.length,words.length); k >= 2; k--) {
          if (before.slice(-k).join(' ') === words.slice(0,k).join(' ')) {
            words = words.slice(k);
            break;
          }
        }
      }
      if (words.length) prev.text += ' ' + words.join(' ');
      prev.ids.push(seg.id);
      if (seg.sourceId) prev.sourceIds.push(seg.sourceId);
      prev.endTime = Math.max(prev.endTime,seg.endTime);
      prev.duration = prev.endTime - prev.startTime;
      prev.lastAt = Date.now();
    }
    const p = this.pending;
    const trimmed = p.text.trim();
    // A trailing ellipsis marks a thought continuing in the next fragment
    // (common in ASR partial windows), not a sentence end.
    const hem = /\.\.\.\s*$/.test(trimmed) || /…\s*$/.test(trimmed);
    const complete = !hem && (/[.!?।]["')’”]*$/.test(trimmed) ||
      /^(yes|no|right|okay|yeah|nope|sure|thanks)$/i.test(trimmed));
    const spanSec = (p.endTime ?? p.startTime) - (p.startTime ?? 0);
    if (complete || p.text.length >= 260 || spanSec >= this.maxSpanSec) return this.flushAll('boundary');
    // Wait for the next fragment of the same sentence. The deadline is
    // measured from the last fragment arrival (reset on every join) with a
    // total cap, instead of expiring ~280ms after the first fragment
    // whenever playback is already behind the source clock.
    const deadline = Math.min((p.lastAt ?? p.since) + this.holdMs, p.since + this.maxHoldMs);
    const wait = Math.max(0, deadline - Date.now());
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flushAll('deadline'), wait);
  }

  cancel(id) {
    if (!this.pending || !(this.pending.sourceIds.includes(id) || this.pending.ids.includes(id))) return false;
    this.setGeneration(this.generation);
    return true;
  }

  flushAll(reason = 'end') {
    clearTimeout(this.timer);
    const p = this.pending;
    this.pending = null;
    if (!p) return [];
    p.commitReason = reason;
    p.textLength = p.text.length;
    this.onUtteranceReady?.(p);
    return [p];
  }
}
if (typeof window !== 'undefined') window.UtteranceAssembler = UtteranceAssembler;
if (typeof module !== 'undefined') module.exports = {UtteranceAssembler};
