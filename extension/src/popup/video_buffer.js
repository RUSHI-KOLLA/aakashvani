// Take a rolling, in-memory WebM recording of the *original* player.
// The player remains the input clock for captions/ASR. Only the scheduler
// follows the delayed media element. No recording is stored or uploaded.
class VideoBuffer {
  static mime = 'video/webm; codecs="vp8,opus"';

  constructor(controller, seconds) {
    this.owner = controller;
    this.input = controller.video;
    this.seconds = seconds;
    this.origin = this.input.currentTime;
    this.pending = [];
    this.events = new AbortController();
    this.status = 'filling';
  }

  listen(node, event, callback) {
    node.addEventListener(event, callback, {signal:this.events.signal});
  }

  start() {
    const v = this.input;
    if (!MediaSource.isTypeSupported(VideoBuffer.mime) || !MediaRecorder.isTypeSupported(VideoBuffer.mime)) {
      throw new Error('WebM buffering unavailable');
    }
    this.stream = v.captureStream();
    if (!this.stream.getVideoTracks().length || !this.stream.getAudioTracks().length) {
      throw new Error('No accessible picture or audio');
    }
    const recorder = this.recorder = new MediaRecorder(this.stream, {
      mimeType:VideoBuffer.mime, videoBitsPerSecond:3000000, audioBitsPerSecond:96000,
      videoKeyFrameIntervalDuration:2000,
    });
    const host = this.host = document.createElement('div');
    host.style.cssText = 'position:absolute;pointer-events:none;background:black;overflow:hidden;z-index:1';
    // Keep the output out of player video queries and content-script observers.
    const root = host.attachShadow({mode:'closed'});
    const out = this.output = document.createElement('video');
    out.playsInline = true;
    out.style.cssText = 'width:100%;height:100%;object-fit:contain;display:block';
    const label = this.label = document.createElement('div');
    label.style.cssText = 'position:absolute;inset:0;display:grid;place-items:center;background:#10121c;color:white;font:16px system-ui';
    label.textContent = 'Preparing synchronized playback…';
    root.append(out,label);
    v.after(host);
    this.layout();
    this.volume = v.volume;
    out.volume = v.volume;
    out.muted = v.muted;
    v.volume = 0;
    const self = this;
    this.clock = {
      delayed:true,
      get currentTime() { return self.origin + out.currentTime; },
      get paused() { return out.paused || self.status !== 'playing'; },
      get muted() { return out.muted; },
      get volume() { return out.volume; },
      set volume(value) { out.volume = value; },
    };
    this.owner.scheduler.setVideo(this.clock);
    this.owner.scheduler.buffering = true;
    const media = this.media = new MediaSource();
    out.src = this.url = URL.createObjectURL(media);
    this.listen(media,'sourceopen',() => {
      try {
        this.buffer = media.addSourceBuffer(VideoBuffer.mime);
        this.listen(this.buffer,'updateend',() => this.append());
        this.listen(this.buffer,'error',() => this.fail());
        this.append();
      } catch { this.fail(); }
    });
    this.listen(recorder,'dataavailable', async e => {
      if (!e.data.size) return;
      // Preserve recorder ordering even if blob reads finish out of order.
      const item = {};
      this.pending.push(item);
      if (this.pending.length > 64) return this.fail();
      try { item.bytes = await e.data.arrayBuffer(); this.append(); }
      catch { this.fail(); }
    });
    this.listen(recorder,'stop',() => {
      if (!v.ended && !this.finished) return this.fail();
      this.finished = true;
      this.append();
    });
    this.listen(recorder,'error',() => this.fail());
    this.listen(out,'error',() => this.fail());
    this.listen(out,'playing',() => {
      this.status = 'playing';
      this.label.style.display = 'none';
      this.owner.scheduler.buffering = false;
      this.owner.resumeDubbed();
    });
    this.listen(out,'waiting',() => {
      this.owner.scheduler.buffering = true;
      this.owner.pauseDubbed();
    });
    this.listen(out,'ended',() => this.owner._closeBuffer());
    this.listen(v,'seeking',() => this.pause());
    this.listen(v,'ended',() => {
      if (recorder.state !== 'inactive') recorder.stop();
    });
    recorder.start(250);
    this.timer = setInterval(() => this.check(), 100);
  }

  layout() {
    const v = this.input;
    Object.assign(this.host.style, {
      left:v.offsetLeft+'px', top:v.offsetTop+'px',
      width:v.offsetWidth+'px', height:v.offsetHeight+'px',
    });
  }

  append() {
    if (this.closed || !this.buffer || this.buffer.updating || this.media.readyState !== 'open') return;
    try {
      const ranges = this.buffer.buffered;
      // SourceBuffer removal extends to the next video keyframe. Keep
      // spare groups of pictures so eviction cannot invalidate the playhead.
      const cutoff = this.output.currentTime - 10;
      if (ranges.length && ranges.start(0) < cutoff - 5) {
        this.buffer.remove(0,cutoff);
      } else if (this.pending[0]?.bytes) {
        this.buffer.appendBuffer(this.pending.shift().bytes);
      } else if (this.finished && !this.pending.length) {
        this.media.endOfStream();
      }
    } catch { this.fail(); }
  }

  recoveryRate(excess) {
    if (excess < 0.25) return 1;
    if (excess < 0.8) return Math.min(this.output.playbackRate, 1.04);
    // Recover short stalls without skipping frames or dropping the queued
    // dub. Only accelerate more between two already prepared turns.
    if (excess < 1.5) return 1.04;
    const now = this.clock.currentTime;
    let previousEnd = -Infinity;
    let nextStart = Infinity;
    for (const seg of this.owner.scheduler.segments) {
      if (seg.state === 'playing') return 1.04;
      if (seg.state === 'completed') previousEnd = Math.max(previousEnd,seg.targetEnd);
      if (seg.state === 'ready') nextStart = Math.min(nextStart,seg.targetStart);
    }
    if (Number.isFinite(previousEnd) && Number.isFinite(nextStart) &&
        previousEnd <= now && nextStart > now + 0.35) {
      return Math.min(1.35, 1 + excess / 10);
    }
    return 1.04;
  }

  check() {
    const v = this.input;
    if (!v.isConnected || !this.owner._currentVideo()) return this.owner._closeBuffer();
    if (!this.host.isConnected) return this.fail();
    this.layout();
    if (v.seeking || (v.paused && !v.ended) || this.recorder.state === 'paused') return;
    const out = this.output;
    const elapsed = v.currentTime - this.origin;
    // After a decoder stall gradually recover lost lead. Keep speech on
    // the same output clock. Never seek past queued dialogue to catch up.
    const excess = elapsed - out.currentTime - this.seconds;
    if (this.status === 'playing' && !v.ended && !out.paused) {
      const speed = Math.round(this.recoveryRate(excess)*100)/100;
      if (out.playbackRate !== speed) {
        out.playbackRate = speed;
        this.owner.scheduler.handleRateChange(speed);
      }
    }
    if (excess > 8 ||
        (this.status === 'filling' && elapsed > this.seconds + 4.5)) return this.fail();
    if (!out.paused || out.ended || this.starting) return;
    if (this.status === 'filling') {
      this.label.textContent = 'Buffering dub · ' + Math.max(0, Math.ceil(this.seconds - elapsed)) + ' s';
      if (!v.ended && elapsed < this.seconds) return;
      if (!out.buffered.length) {
        if (this.finished && !this.pending.length) this.fail();
        return;
      }
      // A cold model may need a few more seconds to finish the opening cue.
      const c = this.owner;
      if (!v.ended && elapsed < this.seconds + 4 && (c.inflight.length || c._capture?.busy) &&
          !c.scheduler.segments.some(s => s.state === 'ready')) return;
    }
    this.starting = true;
    out.play().catch(() => { if (!v.paused || v.ended) this.fail(); })
      .finally(() => { this.starting = false; });
  }

  pause() {
    if (this.input.ended) return;
    if (this.recorder.state === 'recording') this.recorder.pause();
    this.output.pause();
    this.owner.scheduler.buffering = true;
    this.owner.pauseDubbed();
  }

  resume() {
    if (this.recorder.state === 'paused') this.recorder.resume();
    this.check();
  }

  volumeChanged() {
    this.output.muted = this.input.muted;
    if (this.input.volume > 0) {
      this.output.volume = this.volume = this.input.volume;
      this.input.volume = 0;
    }
    this.owner.scheduler.syncVolume();
  }

  fail() {
    if (this.closed) return;
    this.owner._bufferFailed = true;
    // ASR and speaker readers own clones on the same source clock.
    // Keep them alive when only the delayed decoder failed.
    this.owner.flush(false, true);
    this.owner.showBanner('Video buffering unavailable. Continuing with direct playback.');
    this.owner._startSpeech();
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    this.events.abort();
    this.owner.scheduler.handleRateChange(this.input.playbackRate || 1);
    if (this.recorder && this.recorder.state !== 'inactive') this.recorder.stop();
    this.stream?.getTracks().forEach(t => t.stop());
    this.pending.length = 0;
    if (this.output) {
      this.output.pause();
      this.output.removeAttribute('src');
      this.output.load();
    }
    if (this.url) URL.revokeObjectURL(this.url);
    this.host?.remove();
    if (this.volume != null && this.input.volume === 0) this.input.volume = this.volume;
  }
}
window.VideoBuffer = VideoBuffer;
