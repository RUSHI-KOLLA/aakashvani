// Per-tab, per-playback anonymous centroids. Never persist vectors or send
// them to the page. Uncertain turns inherit the last voice without updating it.
class TurnProfiles {
  constructor() {
    this.centers = [];
    this.last = 0;
  }

  classify(vector) {
    const label = (index, uncertain) => ({speakerId:index ? 'B' : 'A', uncertain});
    if (!vector || vector.length !== 256 || !vector.every(Number.isFinite)) return label(this.last,true);
    const scores = this.centers.map(c => c.reduce((sum,x,i) => sum + x*vector[i],0));
    if (!scores.length || (scores.length === 1 && scores[0] < 0.32)) {
      this.last = this.centers.length;
      this.centers.push(vector.slice());
      return label(this.last,false);
    }
    const best = scores[1] > scores[0] ? 1 : 0;
    if (scores[best] < 0.46 || Math.abs(scores[0]-scores[1]) < 0.09) return label(this.last,true);
    this.last = best;
    const updated = this.centers[best].map((x,i) => x*0.85 + vector[i]*0.15);
    const norm = Math.hypot(...updated);
    this.centers[best] = updated.map(x => x/norm);
    return label(best,false);
  }
}

// Runs even when captions supply the text. Shares the original player capture
// with the buffer and ASR. This reader calls the embedding endpoint only.
class SpeakerTracker extends LiveSpeech {
  constructor(video, report) {
    super(video, null, report);
    this.profiles = new TurnProfiles();
    this.turns = [];
    this.report = report;
    this.chunkSeconds = 1.5;
    this.failures = 0;
  }

  async drain() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.queue.length) {
        const job = this.queue.shift();
        const result = await chrome.runtime.sendMessage({
          type:'SPEAKER_WINDOW', audio:asrPcmToWavBase64(job.data),
        }).catch(() => null);
        if (job.epoch !== this.epoch) continue;
        if (!result?.ok) {
          // A busy engine or one timeout must not disable an entire session.
          this.dropped++;
          if (++this.failures < 4) continue;
          this.report({message:'Speaker analysis unavailable'});
          return;
        }
        this.failures = 0;
        this.turns.push({start:job.start, end:job.start+job.data.length*job.rate/16000,
          ...this.profiles.classify(result.embedding)});
        if (this.turns.length > 48) this.turns.shift();
      }
    } finally { this.busy = false; }
  }

  // Whisper word timestamps allow clean turns to split inside one ASR chunk.
  // A speaker change must be supported by a confident window.
  split(part, origin, rate) {
    if (!part.words?.length) return [part];
    const groups = [];
    for (const word of part.words) {
      const match = this.at(origin + word.start*rate, origin + word.end*rate);
      const last = groups[groups.length-1];
      const speakerId = match && !match.uncertain ? match.speakerId : last?.speakerId;
      if (!last || (speakerId && last.speakerId && last.speakerId !== speakerId)) {
        groups.push({...part,speakerId,start:word.start,end:word.end,text:word.text.trim()});
      } else {
        last.speakerId ||= speakerId;
        last.end = word.end;
        last.text += ' ' + word.text.trim();
      }
    }
    return groups.length > 1 ? groups : [part];
  }

  at(start, end) {
    let best, overlap = 0;
    for (const turn of this.turns) {
      const duration = Math.min(turn.end,end) - Math.max(turn.start,start);
      if (duration > overlap) { overlap = duration; best = turn; }
    }
    return best;
  }

  stop() {
    super.stop();
    this.profiles = new TurnProfiles();
    this.turns.length = 0;
  }
}
window.SpeakerTracker = SpeakerTracker;
if (typeof module !== 'undefined') module.exports = {TurnProfiles};
