// AakashVani cue timeline — records the observed caption timeline of a video
// and replays it on subsequent watches so the dub can be scheduled at the
// EXACT cue times instead of "as soon as the TTS finishes".
//
// Storage: IndexedDB `aakashvani_timeline` (separate from the translation/TTS
// caches, so eviction policies don't interact). One record per video key.
// LRU eviction across keys, hard cap on videos and cues per video.
// Falls back to in-memory bookkeeping when IDB is unavailable (fresh/private
// windows) — the in-memory copy still enables exact scheduling within the session.

const TIMELINE_DB = 'aakashvani_timeline';
const TIMELINE_DB_VERSION = 1;
const TIMELINE_STORE = 'timelines';
const MAX_VIDEOS = 30;               // LRU cap across all videos
const MAX_CUES_PER_VIDEO = 4000;     // ~11 h of continuous speech at 10 cues/min
const PERSIST_DEBOUNCE_MS = 1500;

function _videoKeyFromLocation() {
  try {
    const u = new URL(window.location.href);
    const v = u.searchParams.get('v');
    if (v) return `yt:${v}`;
    const shorts = u.pathname.match(/^\/shorts\/([\w-]{6,})/);
    if (shorts) return `yt:${shorts[1]}`;
    const embed = u.pathname.match(/^\/embed\/([\w-]{6,})/);
    if (embed) return `yt:${embed[1]}`;
    // Generic (e.g. local fixture server): stable per page URL.
    return `url:${u.origin}${u.pathname}`;
  } catch (_) {
    return 'unknown';
  }
}

class CueTimeline {
  constructor() {
    this.videoKey = _videoKeyFromLocation();
    this.cues = [];               // [{start, end, text, source, observedAt}]
    this._byKey = new Map();      // `${Math.round(start*10)}|${text}` → index, for dedupe
    this._loaded = false;
    this._loadedFromStorage = false;  // gates replay ownership of the caption pipeline
    this._dirty = false;
    this._persistTimer = null;
    this._idbAvailable = true;
    this._db = null;
    this._pending = [];   // captions recorded before _load finished
  }

  _norm(text) {
    return (text || '').trim().replace(/\s+/g, ' ').toLowerCase();
  }

  _key(start, text) {
    return `${Math.round(start * 10)}|${this._norm(text).slice(0, 200)}`;
  }

  async init() {
    try {
      this._db = await this._openDb();
      await this._load();
      this._loaded = true;
    } catch (e) {
      console.warn('[AakashVani] CueTimeline: IndexedDB unavailable — timeline will not persist across reloads:', e);
      this._idbAvailable = false;
      this._loaded = true;
    }
    return this._loaded;
  }

  _openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(TIMELINE_DB, TIMELINE_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(TIMELINE_STORE)) {
          const store = db.createObjectStore(TIMELINE_STORE, { keyPath: 'videoKey' });
          store.createIndex('updatedAt', 'updatedAt');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('timeline open failed'));
    });
  }

  _load() {
    return new Promise((resolve, reject) => {
      const tx = this._db.transaction(TIMELINE_STORE, 'readonly');
      const req = tx.objectStore(TIMELINE_STORE).get(this.videoKey);
      req.onsuccess = () => {
        const rec = req.result;
        if (rec && Array.isArray(rec.cues)) {
          this.cues = rec.cues;
          if (this.cues.length > 0) this._loadedFromStorage = true;
          this.cues.forEach(c => this._byKey.set(this._key(c.start, c.text), true));
          console.log(`[AakashVani] Cue timeline loaded for ${this.videoKey}: ${this.cues.length} cues (replay mode: ${this._loadedFromStorage})`);
        }
        // Flush captions captured before load completed.
        const pending = this._pending;
        this._pending = [];
        this._loaded = true;
        for (const p of pending) this.record(p.text, p.start, p.end, p.source);
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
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
  record(text, start, end, source = 'dom') {
    const norm = this._norm(text);
    if (!norm) return false;
    if (!Number.isFinite(start) || start < 0) return false;
    if (!this._loaded) {
      this._pending.push({ text: text.trim(), start, end, source });
      return false;
    }
    const key = this._key(start, norm);
    if (this._byKey.has(key)) return false;
    this._byKey.set(key, true);
    this.cues.push({
      start,
      end: Number.isFinite(end) && end > start ? end : start + 3,
      text: text.trim(),
      source,
      observedAt: Date.now(),
    });
    if (this.cues.length > MAX_CUES_PER_VIDEO) {
      // Keep the largest gap structure — drop earliest cues beyond the cap.
      const dropped = this.cues.splice(0, this.cues.length - MAX_CUES_PER_VIDEO);
      for (const c of dropped) this._byKey.delete(this._key(c.start, c.text));
    }
    this._dirty = true;
    this._schedulePersist();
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

  _schedulePersist() {
    if (this._persistTimer) return;
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      this.persistNow().catch(e => console.warn('[AakashVani] timeline persist failed:', e));
    }, PERSIST_DEBOUNCE_MS);
    if (typeof this._persistTimer.unref === 'function') this._persistTimer.unref();
  }

  async persistNow() {
    if (!this._idbAvailable || !this._db) return;
    if (!this._dirty) return;
    this._dirty = false;
    const rec = {
      videoKey: this.videoKey,
      cues: this.cues,
      cueCount: this.cues.length,
      updatedAt: Date.now(),
    };
    await new Promise((resolve, reject) => {
      const tx = this._db.transaction(TIMELINE_STORE, 'readwrite');
      const store = tx.objectStore(TIMELINE_STORE);
      store.put(rec);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    // LRU across videos: keep newest MAX_VIDEOS.
    try {
      const all = await new Promise((resolve, reject) => {
        const tx = this._db.transaction(TIMELINE_STORE, 'readonly');
        const rows = [];
        const cursor = tx.objectStore(TIMELINE_STORE).openCursor();
        cursor.onsuccess = (e) => {
          const c = e.target.result;
          if (c) { rows.push({ key: c.key, updatedAt: c.value.updatedAt || 0 }); c.continue(); }
          else resolve(rows);
        };
        cursor.onerror = () => reject(cursor.error);
      });
      if (all.length > MAX_VIDEOS) {
        all.sort((a, b) => b.updatedAt - a.updatedAt);
        const drop = all.slice(MAX_VIDEOS);
        const tx = this._db.transaction(TIMELINE_STORE, 'readwrite');
        for (const d of drop) tx.objectStore(TIMELINE_STORE).delete(d.key);
      }
    } catch (e) {
      console.warn('[AakashVani] timeline LRU prune failed:', e);
    }
  }
}

// Export for the content-script world (global) and for Node tests.
if (typeof window !== 'undefined') {
  window.CueTimeline = CueTimeline;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { CueTimeline, TIMELINE_DB };
}
