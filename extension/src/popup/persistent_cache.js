// AakashVani PersistentCache — IndexedDB-backed LRU cache for translation and TTS.
// Survives extension reload, respects _cacheMax (20 entries).
// Works in Chrome extension context (content script / popup / offscreen).
// Graceful degradation: if IndexedDB unavailable, operates in-memory only.

class PersistentCache {
  constructor(name, maxEntries = 20) {
    this.name = name;
    this.maxEntries = maxEntries;
    this.db = null;
    this.storeName = `cache_${name}`;
    this._memoryFallback = new Map(); // In-memory fallback when IDB unavailable
    this._idbAvailable = true;
  }

  async init() {
    // Try to open IndexedDB
    try {
      await this._openDatabase();
    } catch (e) {
      console.warn(`[AakashVani] PersistentCache "${this.name}": IndexedDB unavailable, falling back to in-memory only:`, e.message);
      this._idbAvailable = false;
      this.db = null;
    }
  }

  _openDatabase() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('AakashVaniCache', 1);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(this.storeName)) {
          const store = db.createObjectStore(this.storeName, { keyPath: 'key' });
          store.createIndex('timestamp', 'timestamp', { unique: false });
        }
      };
      req.onsuccess = (e) => {
        this.db = e.target.result;
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
  }

  async get(key) {
    if (!this._idbAvailable || !this.db) {
      return this._memoryFallback.get(key);
    }
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(this.storeName, 'readonly');
      const req = tx.objectStore(this.storeName).get(key);
      req.onsuccess = () => resolve(req.result?.value);
      req.onerror = () => reject(req.error);
    });
  }

  async set(key, value) {
    // Always update memory fallback for fast reads
    this._memoryFallback.set(key, value);
    // Enforce LRU in memory fallback
    if (this._memoryFallback.size > this.maxEntries) {
      const firstKey = this._memoryFallback.keys().next().value;
      this._memoryFallback.delete(firstKey);
    }

    if (!this._idbAvailable || !this.db) {
      return;
    }

    // Check count and evict if at capacity
    const count = await this._count();
    if (count >= this.maxEntries) {
      await this._evictOldest();
    }

    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(this.storeName, 'readwrite');
      const req = tx.objectStore(this.storeName).put({
        key,
        value,
        timestamp: Date.now()
      });
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }

  async _count() {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(this.storeName, 'readonly');
      const req = tx.objectStore(this.storeName).count();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async _evictOldest() {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(this.storeName, 'readwrite');
      const index = tx.objectStore(this.storeName).index('timestamp');
      const req = index.openCursor();
      req.onsuccess = (e) => {
        const cursor = e.target.result;
        if (cursor) {
          cursor.delete();
          resolve();
        } else {
          resolve();
        }
      };
      req.onerror = () => reject(req.error);
    });
  }

  async clear() {
    // Clear memory fallback
    this._memoryFallback.clear();

    if (!this._idbAvailable || !this.db) {
      return;
    }

    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(this.storeName, 'readwrite');
      const req = tx.objectStore(this.storeName).clear();
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }

  async hydrate(memoryMap) {
    if (!this._idbAvailable || !this.db) {
      // Load from memory fallback
      for (const [key, value] of this._memoryFallback) {
        memoryMap.set(key, value);
      }
      return;
    }

    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(this.storeName, 'readonly');
      const req = tx.objectStore(this.storeName).getAll();
      req.onsuccess = () => {
        for (const entry of req.result) {
          memoryMap.set(entry.key, entry.value);
        }
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
  }
}

// Expose for browser context
if (typeof window !== 'undefined') {
  window.PersistentCache = PersistentCache;
}

// CommonJS export for Node.js tests
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { PersistentCache };
}