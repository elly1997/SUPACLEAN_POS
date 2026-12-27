/**
 * Cache for "last sync" data so Customers, Price List (items), Services show when offline.
 * Stored in IndexedDB; updated when API calls succeed; read when API fails due to network.
 * Keys come from syncCacheKey(), so a saved copy is only shown to the same user, for the same
 * branch and the same dates/filters it was loaded with.
 */

const DB_NAME = 'supaclean-sync-cache';
const STORE_NAME = 'cache';
// v2: keys carry user, branch and filters. Older copies did not say whose they were, so they are dropped.
const DB_VERSION = 2;
const MAX_ENTRIES = 200;
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/** Same for every branch, so switching branch must not hide the saved copy. */
const SHARED_ACROSS_BRANCHES = new Set(['items', 'services', 'settings', 'branches']);

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(req.result);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (db.objectStoreNames.contains(STORE_NAME)) db.deleteObjectStore(STORE_NAME);
      const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
      store.createIndex('syncedAt', 'syncedAt');
    };
  });
}

function currentUser() {
  try {
    return JSON.parse(localStorage.getItem('sessionUser')) || {};
  } catch (_) {
    return {};
  }
}

/**
 * Build the key before sending the request: the user may switch branch while it is in flight.
 * @param {string} name - e.g. 'customers', 'expenses'
 * @param {object} [params] - dates/filters that change what the server returns
 */
export function syncCacheKey(name, params = {}) {
  const user = currentUser();
  const branch = user.role === 'admin' ? localStorage.getItem('selectedBranchId') : user.branchId;
  const filters = Object.keys(params || {})
    .filter((k) => params[k] != null && params[k] !== '')
    .sort()
    .map((k) => [k, String(params[k])]);
  return JSON.stringify([
    name,
    user.id ?? null,
    SHARED_ACROSS_BRANCHES.has(name) ? null : String(branch || 'all'),
    filters,
  ]);
}

export function noOfflineCopyError() {
  return new Error('You are offline and there is no saved copy for this branch and date.');
}

/**
 * @param {string} key - from syncCacheKey()
 * @returns {Promise<{ data: any, syncedAt: string }|null>}
 */
export async function getSyncCache(key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(key);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => reject(req.error);
    tx.oncomplete = () => db.close();
  });
}

/** Every date and filter gets its own entry, so drop old ones and cap the total (oldest first). */
function prune(store) {
  const cutoff = new Date(Date.now() - MAX_AGE_MS).toISOString();
  const count = store.count();
  count.onsuccess = () => {
    let excess = count.result - MAX_ENTRIES;
    store.index('syncedAt').openKeyCursor().onsuccess = (e) => {
      const cursor = e.target.result;
      if (!cursor || (excess <= 0 && cursor.key >= cutoff)) return;
      store.delete(cursor.primaryKey);
      excess -= 1;
      cursor.continue();
    };
  };
}

/**
 * @param {string} key - from syncCacheKey()
 * @param {any} data
 * @returns {Promise<boolean>} true if stored; false if skipped (quota, private mode, etc.)
 */
export async function setSyncCache(key, data) {
  try {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put({ key, data, syncedAt: new Date().toISOString() });
      prune(store);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    return true;
  } catch (err) {
    const name = err?.name || '';
    const msg = String(err?.message || err || '');
    if (name === 'QuotaExceededError' || /quota|exceeded|limit|storage/i.test(msg)) {
      console.warn('[sync-cache] Browser storage full or blocked; skipping cache for', key);
    } else {
      console.warn('[sync-cache] Could not save', key, err);
    }
    return false;
  }
}

export function isNetworkError(error) {
  if (!error) return false;
  const noResponse = !error.response && error.request;
  const code = error.code || '';
  const msg = (error.message || '').toLowerCase();
  return (
    noResponse ||
    code === 'ECONNREFUSED' ||
    code === 'ECONNABORTED' ||
    msg.includes('network error') ||
    msg.includes('failed to fetch') ||
    msg.includes('timeout')
  );
}

/** Use cache immediately when offline so we don't wait for request timeout. */
export function isOffline() {
  return typeof navigator !== 'undefined' && !navigator.onLine;
}
