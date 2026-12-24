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
        this.listen(this.buffer,'error',() => this.fail('sourcebuffer-error'));
        this.append();
      } catch { this.fail('sourceopen'); }
    });
    this.listen(recorder,'dataavailable', async e => {
      if (!e.data.size) return;
      // Preserve recorder ordering even if blob reads finish out of order.
      const item = {};
      this.pending.push(item);
      if (this.pending.length > 64) return this.fail('pending-overflow');
      try { item.bytes = await e.data.arrayBuffer(); this.append(); }
      catch { this.fail('data-read'); }
    });
    this.listen(recorder,'stop',() => {
      if (!v.ended && !this.finished) return this.fail('recorder-stop');
      this.finished = true;
      this.append();
    });
    this.listen(recorder,'error',() => this.fail('recorder-error'));
    this.listen(out,'error',() => this.fail('output-error'));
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
    if (excess < 0.8) return 1.06;
    // Recover lost lead gradually. Higher rates apply only while excess
    // lag exists; the scheduler mirrors this rate onto dub playback.
    if (excess < 1.5) return 1.12;
    const now = this.clock.currentTime;
    let previousEnd = -Infinity;
    let nextStart = Infinity;
    for (const seg of this.owner.scheduler.segments) {
      if (seg.state === 'playing') return 1.25;
      if (seg.state === 'completed') previousEnd = Math.max(previousEnd,seg.targetEnd);
      if (seg.state === 'ready') nextStart = Math.min(nextStart,seg.targetStart);
    }
    if (Number.isFinite(previousEnd) && Number.isFinite(nextStart) &&
        previousEnd <= now && nextStart > now + 0.35) {
      return Math.min(1.5, 1 + excess / 8);
    }
    return 1.12;
  }

  check() {
    const v = this.input;
    if (!v.isConnected) { globalThis.AV_traceSafe?.('buffer.fail',{reason:'input-disconnected'}); return this.owner._closeBuffer(); }
    if (!this.owner._currentVideo()) { globalThis.AV_traceSafe?.('buffer.fail',{reason:'not-current-video',inAd:this.owner._inAd,navigating:this.owner._navigating}); return this.owner._closeBuffer(); }
    if (!this.host.isConnected) return this.fail('host-disconnected');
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
      // Decoder-stall recovery: runtime traces show the MediaSource decoder
      // wedging at a fixed frame (playhead frozen, readyState 2) while data
      // keeps appending ahead of it. Seeking forward within the buffered
      // ranges recreates the decoder at a later keyframe. Failing the whole
      // buffer at 8s of lag (the old behaviour) discarded synchronized
      // playback over a recoverable stall.
      if (out.currentTime !== this._lastOutT) {
        this._lastOutT = out.currentTime;
        this._stallSince = Date.now();
        this._stallSeeks = 0;
      } else if (Date.now() - (this._stallSince || Date.now()) > 1200 && excess > 1) {
        let dest = null;
        try {
          const br = out.buffered;
          for (let i = 0; i < br.length; i++) {
            const end = br.end(i);
            if (end > out.currentTime + 1) {
              dest = Math.min(Math.max(out.currentTime + 2, br.start(i) + 0.05), end - 0.3);
              break;
            }
          }
        } catch (_) {}
        if (dest != null && dest > out.currentTime + 0.5) {
          this._stallSeeks = (this._stallSeeks || 0) + 1;
          globalThis.AV_traceSafe?.('buffer.seek-recover', {
            from: +out.currentTime.toFixed(2), to: +dest.toFixed(2), seeks: this._stallSeeks,
          });
          if (this._stallSeeks > 6) return this.fail('stall-unrecoverable');
          out.currentTime = dest;
          this._stallSince = Date.now();
          this._lastOutT = dest;
          out.play().catch(() => {});
        }
      }
    }
    if (excess > 25) return this.fail('excess-lag ' + excess.toFixed(2) + 's');
    if (this.status === 'filling' && elapsed > this.seconds + 20) return this.fail('filling-timeout');
    if (!out.paused || out.ended || this.starting) return;
    if (this.status === 'filling') {
      this.label.textContent = 'Buffering dub · ' + Math.max(0, Math.ceil(this.seconds - elapsed)) + ' s';
      if (!v.ended && elapsed < this.seconds) return;
      if (!out.buffered.length) {
        if (this.finished && !this.pending.length) this.fail('finished-empty');
        else if (elapsed > this.seconds + 4.5) this.fail('filling-no-data');
        return;
      }
      // A cold model may need several more seconds to finish the opening
      // cue; waiting for it must not trip the filling timeout when data
      // is arriving steadily.
      const c = this.owner;
      if (!v.ended && elapsed < this.seconds + 20 && (c.inflight.length || c._capture?.busy) &&
          !c.scheduler.segments.some(s => s.state === 'ready')) return;
    }
    // When a dub is already queued, apply the mix before the decoder
    // outputs its first sample, not after the asynchronous playing event.
    if (this.owner.scheduler.segments.some(s => s.state === 'ready' || s.state === 'playing')) {
      this.owner.scheduler.duck(true);
    }
    // MediaRecorder's first chunk often leaves a tiny range followed by a
    // gap (measured [0,0.2] then [1.14,...]); starting inside the gap can
    // leave play() pending forever. Start at the first substantial range.
    try {
      const br = out.buffered;
      if (br && br.length > 1 && br.end(0) < 1 && out.currentTime < br.start(1)) {
        out.currentTime = br.start(1) + 0.05;
      }
    } catch (_) {}
    this.starting = true;
    // A pending play() must not wedge startup: clear the flag on a timeout
    // so check() retries instead of waiting for a promise that may never
    // settle while the decoder sits in a gap.
    const playTimer = setTimeout(() => { this.starting = false; }, 1500);
    out.play().catch(() => { if (!v.paused || v.ended) this.fail('output-play-rejected'); })
      .finally(() => { clearTimeout(playTimer); this.starting = false; });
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

  fail(reason = 'unknown') {
    if (this.closed) return;
    globalThis.AV_traceSafe?.('buffer.fail', {
      reason, status: this.status,
      inT: this.input?.currentTime, outT: this.output?.currentTime,
      recorder: this.recorder?.state,
    });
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
