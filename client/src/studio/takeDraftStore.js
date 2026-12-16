// Keeps the recording page's unsent audio (recorded parts, uploaded files and
// the scripts typed or loaded for them) in this browser's IndexedDB, so a
// reload or a closed tab does not lose them. Each audio file is written once;
// edits (a pasted script, a removed file) rewrite only the small metadata row.
// Everything here is best effort: with no IndexedDB the page works as before.

const DB_NAME = 'voice-studio-drafts';
const DB_VERSION = 1;
const BLOBS = 'blobs';
const DRAFTS = 'drafts';

let dbPromise = null;
function openDb() {
  if (!globalThis.indexedDB) return Promise.resolve(null);
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(BLOBS)) db.createObjectStore(BLOBS);
        if (!db.objectStoreNames.contains(DRAFTS)) db.createObjectStore(DRAFTS);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    });
  }
  return dbPromise;
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function read(store, key) {
  return new Promise((resolve) => {
    const request = store.get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(undefined);
  });
}

// The audio file of a take is stored under an id that follows the File object.
const blobIds = new WeakMap();
function blobIdOf(file) {
  let id = blobIds.get(file);
  if (!id) {
    id = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    blobIds.set(file, id);
  }
  return id;
}

/** What is saved for a take: everything but the page-local object URL. */
export function takeMeta(take) {
  const { file, url, ...rest } = take;
  return { ...rest, blobId: blobIdOf(file), fileName: file?.name || '', fileType: file?.type || '' };
}

export function draftKey(email, forEmail = '') {
  return `${String(email || '').toLowerCase()}|${String(forEmail || '').toLowerCase()}`;
}

/** The saved takes for key, as takes again (with fresh object URLs). */
export async function loadDraft(key) {
  try {
    const db = await openDb();
    if (!db) return [];
    const tx = db.transaction([DRAFTS, BLOBS], 'readonly');
    const metas = (await read(tx.objectStore(DRAFTS), key)) || [];
    const takes = [];
    for (const meta of metas) {
      const blob = await read(tx.objectStore(BLOBS), meta.blobId);
      if (!blob) continue;
      const { blobId, fileName, fileType, ...rest } = meta;
      const file = blob instanceof File ? blob : new File([blob], fileName || 'recording', { type: fileType || blob.type });
      blobIds.set(file, blobId);
      takes.push({ ...rest, file, url: URL.createObjectURL(file) });
    }
    return takes;
  } catch {
    return [];
  }
}

/**
 * Saves takes as the draft for key: new audio files are added, the metadata
 * row replaced, and audio no draft refers to any more is deleted.
 */
export async function saveDraft(key, takes) {
  try {
    const db = await openDb();
    if (!db) return;
    const metas = takes.map(takeMeta);
    const tx = db.transaction([DRAFTS, BLOBS], 'readwrite');
    const drafts = tx.objectStore(DRAFTS);
    const blobs = tx.objectStore(BLOBS);
    const existing = new Set(await new Promise((resolve) => {
      const request = blobs.getAllKeys();
      request.onsuccess = () => resolve(request.result || []);
      request.onerror = () => resolve([]);
    }));
    takes.forEach((take, index) => {
      if (!existing.has(metas[index].blobId)) blobs.put(take.file, metas[index].blobId);
    });
    if (metas.length) drafts.put(metas, key); else drafts.delete(key);
    // Other drafts (another person a super user uploads for) keep their audio.
    const kept = new Set(metas.map((meta) => meta.blobId));
    const others = await new Promise((resolve) => {
      const request = drafts.getAll();
      request.onsuccess = () => resolve(request.result || []);
      request.onerror = () => resolve([]);
    });
    const otherKeys = await new Promise((resolve) => {
      const request = drafts.getAllKeys();
      request.onsuccess = () => resolve(request.result || []);
      request.onerror = () => resolve([]);
    });
    others.forEach((list, index) => {
      if (otherKeys[index] === key) return;
      for (const meta of list || []) kept.add(meta.blobId);
    });
    for (const id of existing) if (!kept.has(id)) blobs.delete(id);
    await done(tx);
  } catch (error) {
    console.warn('[studio] could not save unsent audio in this browser', error?.message || error);
  }
}
