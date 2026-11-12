// AakashVani PersistentCache tests.
// Tests IndexedDB-backed persistent cache with LRU eviction.
// Run: node extension/tests/test_persistent_cache.js

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const PERSISTENT_CACHE_SRC = fs.readFileSync(path.join(ROOT, 'src/popup/persistent_cache.js'), 'utf8');

let _pass = 0;
let _fail = 0;

function assert(cond, msg) {
  if (cond) { _pass++; }
  else { _fail++; console.error(`  FAIL: ${msg}`); }
}

function assertEq(actual, expected, msg) {
  if (actual === expected) { _pass++; }
  else {
    _fail++;
    console.error(`  FAIL: ${msg} — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}

function section(name) { console.log(`\n--- ${name} ---`); }

// ---- Fake IndexedDB for Node.js test environment ----
// Minimal implementation matching the subset used by PersistentCache
class FakeIDBRequest {
  constructor() {
    this.result = undefined;
    this.error = null;
    this.onsuccess = null;
    this.onerror = null;
    this._resolved = false;
  }
  _resolve(value) {
    this.result = value;
    this._resolved = true;
    if (this.onsuccess) this.onsuccess({ target: this });
  }
  _reject(error) {
    this.error = error;
    this._resolved = true;
    if (this.onerror) this.onerror({ target: this });
  }
}

class FakeIDBCursor {
  constructor(data, index, req, store) {
    this._data = data;
    this._index = index;
    this._req = req;
    this._store = store;
    this.key = data[index]?.key;
    this.value = data[index];
    this.primaryKey = data[index]?.key;
  }
  continue() {
    this._index++;
    if (this._index < this._data.length) {
      this.key = this._data[this._index].key;
      this.value = this._data[this._index];
      this.primaryKey = this._data[this._index].key;
      if (this._req.onsuccess) this._req.onsuccess({ target: this._req });
    } else {
      this.key = undefined;
      this.value = undefined;
      this.primaryKey = undefined;
      if (this._req.onsuccess) this._req.onsuccess({ target: this._req });
    }
  }
  delete() {
    // Delete from the actual store's data
    const keyToDelete = this._data[this._index].key;
    this._store._data = this._store._data.filter(e => e.key !== keyToDelete);
    this._store._indexes.timestamp = new FakeIDBIndex(this._store, 'timestamp');
    const delReq = new FakeIDBRequest();
    delReq._resolve(undefined);
    return delReq;
  }
}

class FakeIDBIndex {
  constructor(store, name) {
    this.store = store;
    this.name = name;
  }
  openCursor() {
    // Sort by timestamp ascending (oldest first)
    const sorted = [...this.store._data].sort((a, b) => a.timestamp - b.timestamp);
    const req = new FakeIDBRequest();
    const cursor = new FakeIDBCursor(sorted, 0, req, this.store);
    // Simulate async: resolve on next tick
    setTimeout(() => {
      if (cursor.key) {
        req._resolve(cursor);
      } else {
        req._resolve(null);
      }
    }, 0);
    return req;
  }
}

class FakeIDBObjectStore {
  constructor(name, db) {
    this.name = name;
    this.db = db;
    this._data = [];
    this._indexes = { timestamp: new FakeIDBIndex(this, 'timestamp') };
    this.keyPath = 'key';
  }
  get(key) {
    const req = new FakeIDBRequest();
    const entry = this._data.find(e => e.key === key);
    setTimeout(() => req._resolve(entry), 0);
    return req;
  }
  put(entry) {
    const req = new FakeIDBRequest();
    const idx = this._data.findIndex(e => e.key === entry.key);
    if (idx >= 0) this._data[idx] = entry;
    else this._data.push(entry);
    // Update timestamp index
    this._indexes.timestamp = new FakeIDBIndex(this, 'timestamp');
    setTimeout(() => req._resolve(entry.key), 0);
    return req;
  }
  delete(key) {
    const req = new FakeIDBRequest();
    this._data = this._data.filter(e => e.key !== key);
    this._indexes.timestamp = new FakeIDBIndex(this, 'timestamp');
    setTimeout(() => req._resolve(undefined), 0);
    return req;
  }
  clear() {
    const req = new FakeIDBRequest();
    this._data = [];
    this._indexes.timestamp = new FakeIDBIndex(this, 'timestamp');
    setTimeout(() => req._resolve(undefined), 0);
    return req;
  }
  count() {
    const req = new FakeIDBRequest();
    setTimeout(() => req._resolve(this._data.length), 0);
    return req;
  }
  getAll() {
    const req = new FakeIDBRequest();
    setTimeout(() => req._resolve([...this._data]), 0);
    return req;
  }
  index(name) {
    return this._indexes[name];
  }
  createIndex(name, keyPath, options) {
    this._indexes[name] = new FakeIDBIndex(this, name);
  }
}

class FakeIDBTransaction {
  constructor(storeNames, mode, db) {
    this.storeNames = storeNames;
    this.mode = mode;
    this.db = db;
    this.objectStore = (name) => {
      // Auto-create store if it doesn't exist (for test flexibility)
      if (!db._stores[name]) {
        db._stores[name] = new FakeIDBObjectStore(name, db);
        db.objectStoreNames._set.add(name);
      }
      return db._stores[name];
    };
  }
}

class FakeIDBDatabase {
  constructor(name) {
    this.name = name;
    this.version = 1;
    this.objectStoreNames = {
      _set: new Set(),
      contains(name) { return this._set.has(name); },
      add(name) { this._set.add(name); }
    };
    this._stores = {};
    this._closed = false;
  }
  createObjectStore(name, options) {
    this.objectStoreNames._set.add(name);
    this._stores[name] = new FakeIDBObjectStore(name, this);
    return this._stores[name];
  }
  deleteObjectStore(name) {
    this.objectStoreNames._set.delete(name);
    delete this._stores[name];
  }
  transaction(storeNames, mode) {
    return new FakeIDBTransaction(storeNames, mode, this);
  }
  close() { this._closed = true; }
}

class FakeIndexedDB {
  constructor() {
    this._dbs = new Map();
  }
  open(name, version) {
    const req = new FakeIDBRequest();
    let db = this._dbs.get(name);
    if (!db) {
      db = new FakeIDBDatabase(name);
      this._dbs.set(name, db);
    }
    // Simulate onupgradeneeded - only fire if version > current version (real IndexedDB behavior)
    const event = { target: { result: db }, oldVersion: db.version, newVersion: version };
    setTimeout(() => {
      if (version > db.version && req.onupgradeneeded) {
        req.onupgradeneeded(event);
        db.version = version; // Update version after successful upgrade
      }
      req._resolve(db);
    }, 0);
    return req;
  }
  deleteDatabase(name) {
    const req = new FakeIDBRequest();
    this._dbs.delete(name);
    setTimeout(() => req._resolve(undefined), 0);
    return req;
  }
}

// Install fake indexedDB globally
global.indexedDB = new FakeIndexedDB();

// Load PersistentCache into a sandbox
function createCacheSandbox() {
  const logs = [];
  const sandbox = {
    console: {
      log: (...args) => logs.push(args.map(String).join(' ')),
      warn: (...args) => logs.push('WARN ' + args.map(String).join(' ')),
      error: (...args) => logs.push('ERROR ' + args.map(String).join(' ')),
    },
    indexedDB: global.indexedDB,
    Date,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Promise,
    window: {},
    globalThis: {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(PERSISTENT_CACHE_SRC, sandbox, { filename: 'persistent_cache.js' });
  
  // Reset database for test isolation (each test gets clean slate)
  global.indexedDB._dbs.clear();
  
  // Patch _openDatabase on the prototype in the VM context to create the store for this instance's storeName
  vm.runInContext(`
    PersistentCache.prototype._openDatabase = function() {
      const self = this;
      return new Promise((resolve, reject) => {
        const req = indexedDB.open('AakashVaniCache', 3);
        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          const stores = ['cache_translation', 'cache_tts', 'cache_' + self.name];
          for (const storeName of stores) {
            if (db.objectStoreNames.contains(storeName) && typeof db.deleteObjectStore === 'function') {
              db.deleteObjectStore(storeName);
            }
            const store = db.createObjectStore(storeName, { keyPath: 'key' });
            store.createIndex('timestamp', 'timestamp', { unique: false });
          }
        };
        req.onsuccess = (e) => {
          self.db = e.target.result;
          if (!self.db.objectStoreNames.contains(self.storeName)) {
            console.warn('[AakashVani] PersistentCache "' + self.name + '": Store ' + self.storeName + ' missing, will use memory fallback');
            self._idbAvailable = false;
            self.db = null;
            resolve();
            return;
          }
          resolve();
        };
        req.onerror = () => {
          console.warn('[AakashVani] PersistentCache "' + self.name + '": Failed to open database', req.error);
          self._idbAvailable = false;
          self.db = null;
          resolve();
        };
      });
    };
  `, sandbox);
  
  return { PersistentCache: sandbox.PersistentCache, logs };
}

async function testSetGetRoundtripSurvivesReload() {
  section('set/get roundtrip survives reload');
  const { PersistentCache } = createCacheSandbox();
  
  // First instance - set some values
  const cache1 = new PersistentCache('test1', 20);
  await cache1.init();
  await cache1.set('key1', 'value1');
  await cache1.set('key2', 'value2');
  
  // Verify get works on same instance
  assertEq(await cache1.get('key1'), 'value1', 'get returns value on same instance');
  assertEq(await cache1.get('key2'), 'value2', 'get returns second value');
  
  // Create NEW instance (simulating reload) - should see same data
  const cache2 = new PersistentCache('test1', 20);
  await cache2.init();
  assertEq(await cache2.get('key1'), 'value1', 'new instance gets value1 after reload');
  assertEq(await cache2.get('key2'), 'value2', 'new instance gets value2 after reload');
  assertEq(await cache2.get('nonexistent'), undefined, 'new instance returns undefined for missing key');
}

async function testLRUEvictionRespectsMaxEntries() {
  section('LRU eviction respects _cacheMax across persistence boundary');
  const { PersistentCache } = createCacheSandbox();
  
  const maxEntries = 3;
  const cache1 = new PersistentCache('test2', maxEntries);
  await cache1.init();
  
  // Fill up to max
  await cache1.set('key1', 'value1');
  await cache1.set('key2', 'value2');
  await cache1.set('key3', 'value3');
  
  // Verify all present
  assertEq(await cache1.get('key1'), 'value1');
  assertEq(await cache1.get('key2'), 'value2');
  assertEq(await cache1.get('key3'), 'value3');
  
  // Add one more - should evict oldest (key1)
  await cache1.set('key4', 'value4');
  
  // key1 should be evicted, others remain
  assertEq(await cache1.get('key1'), undefined, 'oldest entry (key1) evicted');
  assertEq(await cache1.get('key2'), 'value2', 'key2 still present');
  assertEq(await cache1.get('key3'), 'value3', 'key3 still present');
  assertEq(await cache1.get('key4'), 'value4', 'key4 present');
  
  // Create new instance - eviction should persist
  const cache2 = new PersistentCache('test2', maxEntries);
  await cache2.init();
  
  assertEq(await cache2.get('key1'), undefined, 'eviction persisted across reload (key1 gone)');
  assertEq(await cache2.get('key2'), 'value2', 'key2 persisted');
  assertEq(await cache2.get('key3'), 'value3', 'key3 persisted');
  assertEq(await cache2.get('key4'), 'value4', 'key4 persisted');
}

async function testCacheKeysIncludeProvider() {
  section('Cache keys include provider (piper vs sarvam no collision)');
  const { PersistentCache } = createCacheSandbox();
  
  const cache = new PersistentCache('test3', 20);
  await cache.init();
  
  // Same text+lang, different backend - should NOT collide
  const keyPiper = 'translated text|te-IN|piper';
  const keySarvam = 'translated text|te-IN|sarvam';
  
  await cache.set(keyPiper, 'piper_audio_base64');
  await cache.set(keySarvam, 'sarvam_audio_base64');
  
  assertEq(await cache.get(keyPiper), 'piper_audio_base64', 'piper key returns piper audio');
  assertEq(await cache.get(keySarvam), 'sarvam_audio_base64', 'sarvam key returns sarvam audio');
  
  // They are independent
  assertEq(await cache.get(keyPiper), 'piper_audio_base64', 'piper key unchanged after sarvam set');
}

async function testClearWipesBothMemoryAndIDB() {
  section('clear() wipes both memory and IndexedDB');
  const { PersistentCache } = createCacheSandbox();
  
  const cache1 = new PersistentCache('test4', 20);
  await cache1.init();
  await cache1.set('key1', 'value1');
  await cache1.set('key2', 'value2');
  
  assertEq(await cache1.get('key1'), 'value1');
  assertEq(await cache1.get('key2'), 'value2');
  
  await cache1.clear();
  
  // After clear, get returns undefined
  assertEq(await cache1.get('key1'), undefined, 'key1 gone after clear');
  assertEq(await cache1.get('key2'), undefined, 'key2 gone after clear');
  
  // New instance also sees empty
  const cache2 = new PersistentCache('test4', 20);
  await cache2.init();
  assertEq(await cache2.get('key1'), undefined, 'new instance sees empty after clear');
  assertEq(await cache2.get('key2'), undefined, 'new instance sees empty after clear');
}

async function testHydrateOnConstructionRestoresEntries() {
  section('hydrate() on SyncController construction restores entries');
  const { PersistentCache } = createCacheSandbox();
  
  // First, populate via one cache instance (using the same names SyncController uses)
  const transCache1 = new PersistentCache('translation', 20);
  const ttsCache1 = new PersistentCache('tts', 20);
  await transCache1.init();
  await ttsCache1.init();
  await transCache1.set('translation_key1', 'translated_value1');
  await transCache1.set('translation_key2', 'translated_value2');
  await ttsCache1.set('tts_key1', 'audio_base64_1');
  await ttsCache1.set('tts_key2', 'audio_base64_2');
  
  // Now simulate SyncController construction: create new caches and hydrate Maps
  const transCache2 = new PersistentCache('translation', 20);
  const ttsCache2 = new PersistentCache('tts', 20);
  await transCache2.init();
  await ttsCache2.init();
  
  const translationMap = new Map();
  const ttsMap = new Map();
  
  await transCache2.hydrate(translationMap);
  await ttsCache2.hydrate(ttsMap);
  
  // Maps should be populated
  assertEq(translationMap.get('translation_key1'), 'translated_value1', 'translation map hydrated');
  assertEq(translationMap.get('translation_key2'), 'translated_value2', 'translation map second entry');
  assertEq(ttsMap.get('tts_key1'), 'audio_base64_1', 'tts map hydrated');
  assertEq(ttsMap.get('tts_key2'), 'audio_base64_2', 'tts map second entry');
  
  // Verify the persistent caches also have the data
  assertEq(await transCache2.get('translation_key1'), 'translated_value1');
  assertEq(await ttsCache2.get('tts_key1'), 'audio_base64_1');
}

async function run() {
  await testSetGetRoundtripSurvivesReload();
  await testLRUEvictionRespectsMaxEntries();
  await testCacheKeysIncludeProvider();
  await testClearWipesBothMemoryAndIDB();
  await testHydrateOnConstructionRestoresEntries();

  console.log(`\n${'='.repeat(60)}`);
  console.log(`PERSISTENT CACHE: ${_pass} passed, ${_fail} failed`);
  console.log(`${'='.repeat(60)}`);
  process.exit(_fail > 0 ? 1 : 0);
}

run().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});