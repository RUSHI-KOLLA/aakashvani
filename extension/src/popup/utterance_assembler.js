// One pending turn per playback session. Source revision reconciliation runs
// upstream. All three commit paths (timer, force, normal) enter here once.
class UtteranceAssembler {
  constructor(options = {}) {
    this.generation = 0;
    this.pipelineLatencyMs = 2500;
    this.getVideoTime = options.getVideoTime || (() => 0);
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
      this.pending = {...seg, ids:[seg.id], sourceIds:[seg.sourceId].filter(Boolean), speakerId, generation:this.generation, since:Date.now()};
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
    }
    const p = this.pending;
    const complete = /[.!?।]["')’”]*$/.test(p.text.trim()) ||
      /^(yes|no|right|okay|yeah|nope|sure|thanks)$/i.test(p.text.trim());
    if (complete || p.text.length >= 260) return this.flushAll('boundary');
    const remaining = (p.startTime - this.getVideoTime())*1000 - this.pipelineLatencyMs - 150;
    const wait = Math.max(0, Math.min(3800, Math.max(280, remaining)) - (Date.now()-p.since));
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
