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
      // Use version 3 to force upgrade and recreate stores if needed
      const req = indexedDB.open('AakashVaniCache', 3);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        // Create both stores needed: translation and tts
        const stores = ['cache_translation', 'cache_tts'];
        for (const storeName of stores) {
          // Delete existing store if it exists (to handle corrupted state)
          if (db.objectStoreNames.contains(storeName) && typeof db.deleteObjectStore === 'function') {
            db.deleteObjectStore(storeName);
          }
          const store = db.createObjectStore(storeName, { keyPath: 'key' });
          store.createIndex('timestamp', 'timestamp', { unique: false });
        }
      };
      req.onsuccess = (e) => {
        this.db = e.target.result;
        // Verify our store exists
        if (!this.db.objectStoreNames.contains(this.storeName)) {
          console.warn(`[AakashVani] PersistentCache "${this.name}": Store ${this.storeName} missing, will use memory fallback`);
          this._idbAvailable = false;
          this.db = null;
          resolve(); // Resolve anyway, will use memory fallback
          return;
        }
        resolve();
      };
      req.onerror = () => {
        console.warn(`[AakashVani] PersistentCache "${this.name}": Failed to open database`, req.error);
        this._idbAvailable = false;
        this.db = null;
        resolve(); // Resolve anyway, will use memory fallback
      };
    });
  }

  // Ensure store exists, recreate if needed
  async _ensureStore() {
    if (!this._idbAvailable || !this.db) return false;
    if (this.db.objectStoreNames.contains(this.storeName)) return true;
    
    console.warn(`[AakashVani] PersistentCache "${this.name}": Store missing, attempting recovery`);
    try {
      // Close current connection
      this.db.close();
      // Reopen with upgrade
      await this._openDatabase();
      return this._idbAvailable && this.db && this.db.objectStoreNames.contains(this.storeName);
    } catch (e) {
      console.warn(`[AakashVani] PersistentCache "${this.name}": Recovery failed`, e);
      this._idbAvailable = false;
      this.db = null;
      return false;
    }
  }

  async get(key) {
    if (!this._idbAvailable || !this.db) {
      return this._memoryFallback.get(key);
    }
    // Ensure store exists before use
    if (!(await this._ensureStore())) {
      return this._memoryFallback.get(key);
    }
    return new Promise((resolve, reject) => {
      try {
        const tx = this.db.transaction(this.storeName, 'readonly');
        const req = tx.objectStore(this.storeName).get(key);
        req.onsuccess = () => resolve(req.result?.value);
        req.onerror = () => reject(req.error);
      } catch (e) {
        console.warn(`[AakashVani] PersistentCache "${this.name}" get failed, using memory fallback:`, e);
        this._idbAvailable = false;
        resolve(this._memoryFallback.get(key));
      }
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

    // Ensure store exists before use
    if (!(await this._ensureStore())) {
      return;
    }

    // Check count and evict if at capacity
    const count = await this._count();
    if (count >= this.maxEntries) {
      await this._evictOldest();
    }

    return new Promise((resolve, reject) => {
      try {
        const tx = this.db.transaction(this.storeName, 'readwrite');
        const req = tx.objectStore(this.storeName).put({
          key,
          value,
          timestamp: Date.now()
        });
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      } catch (e) {
        console.warn(`[AakashVani] PersistentCache "${this.name}" set failed, using memory fallback:`, e);
        this._idbAvailable = false;
        resolve();
      }
    });
  }

  async _count() {
    if (!this._idbAvailable || !this.db) return 0;
    if (!(await this._ensureStore())) return 0;
    return new Promise((resolve, reject) => {
      try {
        const tx = this.db.transaction(this.storeName, 'readonly');
        const req = tx.objectStore(this.storeName).count();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      } catch (e) {
        console.warn(`[AakashVani] PersistentCache "${this.name}" count failed:`, e);
        this._idbAvailable = false;
        resolve(0);
      }
    });
  }

  async _evictOldest() {
    if (!this._idbAvailable || !this.db) return;
    if (!(await this._ensureStore())) return;
    return new Promise((resolve, reject) => {
      try {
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
      } catch (e) {
        console.warn(`[AakashVani] PersistentCache "${this.name}" evict failed:`, e);
        this._idbAvailable = false;
        resolve();
      }
    });
  }

  async clear() {
    // Clear memory fallback
    this._memoryFallback.clear();

    if (!this._idbAvailable || !this.db) {
      return;
    }

    if (!(await this._ensureStore())) {
      return;
    }

    return new Promise((resolve, reject) => {
      try {
        const tx = this.db.transaction(this.storeName, 'readwrite');
        const req = tx.objectStore(this.storeName).clear();
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      } catch (e) {
        console.warn(`[AakashVani] PersistentCache "${this.name}" clear failed:`, e);
        this._idbAvailable = false;
        resolve();
      }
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

    if (!(await this._ensureStore())) {
      for (const [key, value] of this._memoryFallback) {
        memoryMap.set(key, value);
      }
      return;
    }

    return new Promise((resolve, reject) => {
      try {
        const tx = this.db.transaction(this.storeName, 'readonly');
        const req = tx.objectStore(this.storeName).getAll();
        req.onsuccess = () => {
          for (const entry of req.result) {
            memoryMap.set(entry.key, entry.value);
          }
          resolve();
        };
        req.onerror = () => reject(req.error);
      } catch (e) {
        console.warn(`[AakashVani] PersistentCache "${this.name}" hydrate failed, using memory fallback:`, e);
        this._idbAvailable = false;
        for (const [key, value] of this._memoryFallback) {
          memoryMap.set(key, value);
        }
        resolve();
      }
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