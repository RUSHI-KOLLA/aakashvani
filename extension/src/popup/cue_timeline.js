// Only replay transcripts can persist. Audio and translations stay in memory.
const TIMELINE_DB = 'avReplay3:';
const MAX_VIDEOS = 30;               // LRU cap across all videos
const MAX_CUES_PER_VIDEO = 4000;     // ~11 h of continuous speech at 10 cues/min
const PERSIST_DEBOUNCE_MS = 1500;

function _videoKeyFromLocation() {
  try {
    const u = new URL(window.location.href);
    const v = u.pathname === '/watch' && u.searchParams.get('v');
    if (v) return `yt:${v}`;
    const shorts = u.pathname.match(/^\/shorts\/([\w-]{6,})/);
    if (shorts) return `yt:${shorts[1]}`;
    const embed = u.pathname.match(/^\/(?:embed|live)\/([\w-]{6,})/);
    if (embed) return `yt:${embed[1]}`;
    if (u.hostname === 'youtube.com' || u.hostname.endsWith('.youtube.com')) return null;
    // Generic (e.g. local fixture server): stable per page URL.
    return `url:${u.origin}${u.pathname}`;
  } catch (_) {
    return null;
  }
}

class CueTimeline {
  static currentKey() { return _videoKeyFromLocation(); }

  constructor() {
    this.videoKey = _videoKeyFromLocation();
    this.replay = [];
    this.cues = [];               // [{start, end, text, source, observedAt}]
    this._byKey = new Map();      // `${Math.round(start*10)}|${text}` → index, for dedupe
    this._loaded = false;
    this._loadedFromStorage = false;  // gates replay ownership of the caption pipeline
    this._dirty = false;
    this._persistTimer = null;
    this.enabled = false;
    this._pending = [];   // captions recorded before _load finished
  }

  _speech(text) {
    if (typeof text !== 'string') return '';
    return window.AV_stripCaptionNotice?.(text) ?? text;
  }

  _norm(text) {
    return (text || '').trim().replace(/\s+/g, ' ').toLowerCase();
  }

  _key(start, text) {
    return `${Math.round(start * 10)}|${this._norm(text).slice(0, 200)}`;
  }

  async init() {
    if (!this.videoKey) return false;
    try {
      if (typeof chrome !== 'undefined' && chrome.storage.local.getKeys) {
        const key = TIMELINE_DB + this.videoKey;
        const prefs = await chrome.storage.local.get(['persistentCache','mode']);
        this.enabled = prefs.persistentCache !== false && prefs.mode !== 'off';
        if (this.enabled) {
          const rec = (await chrome.storage.local.get(key))[key];
          if (rec?.videoKey === this.videoKey && Array.isArray(rec.cues)) {
            // Old replay entries bypass live caption validation. Clean them
            // before they can claim playback time or hide valid live cues.
            this.cues = rec.cues.map(c => ({...c, text: this._speech(c?.text)}))
              .filter(c => c.text);
            this.snapshot();
            this._loadedFromStorage = this.cues.length > 0;
            for (const c of this.cues) this._byKey.set(this._key(c.start, c.text), true);
          }
        }
      }
    } catch { this.enabled = false; }
    this._loaded = true;
    for (const c of this._pending.splice(0)) this.record(c.text,c.start,c.end,c.source,c.delivery);
    return true;
  }

  get size() { return this.cues.length; }

  // True only when this page-load found a persisted timeline — i.e. this is a
  // replay of a previously-dubbed video. First-time plays (recording mode)
  // always return false so the DOM capture path stays in charge.
  hasTimeline() { return this._loaded && this._loadedFromStorage && this.cues.length > 0; }

  /**
   * Record an observed caption. Dedupes within a 0.1s window of identical text.
   * start/end are VIDEO-time seconds (what we schedule against).
   */
  record(text, start, end, source = 'dom', delivery) {
    if (!this.videoKey) return false;
    text = this._speech(text);
    const norm = this._norm(text);
    if (!norm) return false;
    if (!Number.isFinite(start) || start < 0) return false;
    if (!this._loaded) {
      this._pending.push({ text: text.trim(), start, end, source, delivery });
      return false;
    }
    const key = this._key(start, norm);
    if (this._byKey.has(key)) return false;
    this._byKey.set(key, true);
    this.cues.push({
      start,
      end: Number.isFinite(end) && end > start ? end : start + 3,
      text: text.trim(),
      source, delivery,
      observedAt: Date.now(),
    });
    if (this.cues.length > MAX_CUES_PER_VIDEO) {
      // Keep the largest gap structure — drop earliest cues beyond the cap.
      const dropped = this.cues.splice(0, this.cues.length - MAX_CUES_PER_VIDEO);
      for (const c of dropped) this._byKey.delete(this._key(c.start, c.text));
    }
    this._dirty = true;
    if (this.enabled) this._schedulePersist();
    return true;
  }

  /** Cues overlapping [fromSec, toSec]. */
  range(fromSec, toSec) {
    return this.cues.filter(c => c.start >= fromSec - 0.001 && c.start <= toSec);
  }

  /** All cues with start >= videoNow, sorted by start (insertion order is already sorted). */
  upcoming(videoNow, limit = Infinity) {
    const out = [];
    for (const c of this.cues) {
      if (c.start >= videoNow) {
        out.push(c);
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  // Freeze replay at load/seek so newly captured words cannot play twice.
  snapshot() {
    this.replay = this.cues.slice().sort((a, b) => a.start - b.start);
  }

  async close() {
    clearTimeout(this._persistTimer);
    await this.persistNow();
  }

  _schedulePersist() {
    if (this._persistTimer) return;
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      this.persistNow().catch(e => console.warn('[AakashVani] timeline persist failed:', e));
    }, PERSIST_DEBOUNCE_MS);
    if (typeof this._persistTimer.unref === 'function') this._persistTimer.unref();
  }

  async persistNow() {
    if (!this.enabled || !this._dirty) return;
    const store = chrome.storage.local;
    const key = TIMELINE_DB + this.videoKey;
    const prefs = await store.get(['persistentCache','mode']);
    if (prefs.persistentCache === false || prefs.mode === 'off' || !this.enabled) return;
    const keys = (await store.getKeys()).filter(k => k.startsWith(TIMELINE_DB) && k !== key);
    if (keys.length >= MAX_VIDEOS || await store.getBytesInUse(keys) > 7000000) {
      const rows = Object.entries(await store.get(keys)).sort((a,b)=>b[1].updatedAt-a[1].updatedAt);
      let bytes = 0;
      await store.remove(rows.filter(([,r],i) => {
        bytes += new Blob([JSON.stringify(r)]).size;
        return i >= MAX_VIDEOS - 1 || bytes > 6000000;
      }).map(([k])=>k));
    }
    if (!this.enabled) return;
    this._dirty = false;
    try {
      await store.set({[key]: {videoKey:this.videoKey, cues:this.cues, updatedAt:Date.now()}});
    } catch { this._dirty = true; }
  }
}

// Export for the content-script world (global) and for Node tests.
if (typeof window !== 'undefined') {
  window.CueTimeline = CueTimeline;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { CueTimeline, TIMELINE_DB };
}
