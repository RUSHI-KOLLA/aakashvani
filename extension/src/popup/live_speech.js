const ASR_SAMPLE_RATE = 16000;
const ASR_CHUNK_SECONDS = 3.0;       // chunk length forwarded for transcription
const ASR_CHUNK_SILENCE_SKIP = 0.006; // skip chunks quieter than this RMS

// Pure helpers (unit-testable without WebAudio):
function asrFloatToPcm16(float32) {
  const out = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    let s = float32[i];
    if (s > 1) s = 1; else if (s < -1) s = -1;
    out[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
  }
  return out;
}

function asrRMS(pcm16) {
  let sum = 0;
  for (let i = 0; i < pcm16.length; i++) {
    const v = pcm16[i] / 32768;
    sum += v * v;
  }
  return pcm16.length ? Math.sqrt(sum / pcm16.length) : 0;
}

function asrChunkSilent(pcm16) {
  return asrRMS(pcm16) < ASR_CHUNK_SILENCE_SKIP;
}

// Wrap raw 16-bit PCM into a minimal WAV container (16 kHz mono, 16-bit).
function asrPcmToWavBase64(pcm16, sampleRate) {
  const lr = 1, br = 2, sr = sampleRate || ASR_SAMPLE_RATE;
  const dataLen = pcm16.byteLength;
  const buf = new ArrayBuffer(44 + dataLen);
  const v = new DataView(buf);
  const w = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + dataLen, true); w(8, 'WAVE');
  w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
  v.setUint16(22, lr, true); v.setUint32(24, sr, true);
  v.setUint32(28, sr * lr * br, true); v.setUint16(32, lr * br, true);
  v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, dataLen, true);
  new Uint8Array(buf, 44).set(new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength));
  const out = new Uint8Array(buf);
  let bin = '';
  const CH = 0x8000;
  for (let i = 0; i < out.length; i += CH) {
    bin += String.fromCharCode.apply(null, out.subarray(i, i + CH));
  }
  return btoa(bin);
}

// Capture the source element only. Tab capture would feed synthesized speech
// back into Whisper and mute normal playback.
class LiveSpeech {
  constructor(video, onResult, onError) {
    this.video = video;
    this.onResult = onResult;
    this.onError = onError;
    this.dropped = 0;
    this.queue = [];
    this.frames = [];
    this.samples = this.quiet = this.epoch = 0;
  }

  async start(sharedStream) {
    try {
      // A second captureStream can interrupt the recorder in Chromium.
      // Own a clone so caption handover never stops the buffer's tracks.
      this.stream = sharedStream
        ? new MediaStream(sharedStream.getAudioTracks().map(track => track.clone()))
        : this.video.captureStream();
      for (const t of this.stream.getVideoTracks()) t.stop();
      const audio = this.stream.getAudioTracks()[0];
      if (!audio) throw new Error('No accessible audio track');
      audio.onended = () => {
        if (this.video.ended) this.finishWindow();
        else this.onError({message:'Video audio track ended'});
      };
      const ctx = this.ctx = new AudioContext({sampleRate: ASR_SAMPLE_RATE});
      this.source = ctx.createMediaStreamSource(this.stream);
      this.node = ctx.createScriptProcessor(1024, 1, 1);
      this.node.onaudioprocess = event => this.push(event.inputBuffer.getChannelData(0));
      this.source.connect(this.node);
      // Output buffer stays silent, the video element plays normally.
      this.node.connect(ctx.destination);
      await ctx.resume();
      return {ok: true};
    } catch (error) {
      this.stop();
      return {ok: false, error: {code: 'asr_capture_failed', message: error.message}};
    }
  }

  reset() {
    this.epoch++;
    this.frames = [];
    this.samples = this.quiet = 0;
    this.queue.length = 0;
  }

  stop() {
    this.reset();
    if (this.node) {
      this.node.onaudioprocess = null;
      this.node.disconnect();
      this.source.disconnect();
    }
    for (const t of this.stream?.getTracks() || []) {
      t.onended = null;
      t.stop();
    }
    this.ctx?.close().catch(() => {});
  }

  push(input) {
    const v = this.video;
    if (v.paused || v.seeking || v.readyState < 3) {
      if (v.seeking && this.samples) this.reset();
      return;
    }
    const rate = v.playbackRate;
    const start = Math.max(0, v.currentTime - input.length * rate / ASR_SAMPLE_RATE);
    if (this.samples && (this.rate !== rate ||
        Math.abs(start - this.startTime - this.samples * rate / ASR_SAMPLE_RATE) > 0.35)) this.reset();
    const pcm = asrFloatToPcm16(input);
    const silent = asrChunkSilent(pcm);
    if (!this.samples) {
      if (silent) return;
      this.startTime = start;
      this.rate = rate;
    }
    this.frames.push(pcm);
    this.samples += pcm.length;
    this.quiet = silent ? this.quiet + pcm.length : 0;
    if (this.samples < ASR_SAMPLE_RATE * (this.chunkSeconds || ASR_CHUNK_SECONDS) &&
        (this.quiet < ASR_SAMPLE_RATE * 0.24 || this.samples < ASR_SAMPLE_RATE * 0.48)) return;
    this.finishWindow();
  }

  finishWindow() {
    if (!this.samples) return;
    const data = new Int16Array(this.samples);
    let offset = 0;
    for (const frame of this.frames) {
      data.set(frame, offset);
      offset += frame.length;
    }
    this.frames = [];
    this.samples = this.quiet = 0;
    // Keep latency bounded even on machines slower than real time.
    if (this.queue.length >= 2) { this.queue.shift(); this.dropped++; }
    this.queue.push({data, start: this.startTime, rate: this.rate, epoch: this.epoch});
    void this.drain();
  }

  async drain() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.queue.length) {
        const job = this.queue.shift();
        const response = await chrome.runtime.sendMessage({
          type: 'ASR_CHUNK', language:this.language || null, audio: asrPcmToWavBase64(job.data),
        }).catch(error => ({ok: false, message: error.message}));
        if (job.epoch !== this.epoch) continue;
        if (!response?.ok) {
          this.onError(response || {message: 'Engine unavailable'});
          return;
        }
        if (response.text) this.onResult(response.text, {...response, start: job.start, rate: job.rate});
      }
    } finally { this.busy = false; }
  }
}
window.LiveSpeech = LiveSpeech;
window.AV_ASR = {asrFloatToPcm16, asrChunkSilent, asrPcmToWavBase64};
