/**
 * Profile-isolated IndexedDB offline `.cbz` storage for MSync Web/PWA.
 * Stores raw `.cbz` archives scoped strictly by `profileId` so switching or locking
 * a private profile never exposes its offline chapters to another profile.
 */
const DB_NAME = "msync-offline-cbz-v1";
const STORE_NAME = "chapters";

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: "id" });
        store.createIndex("by_profile", "profileId", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveCbzForProfile(profileId, { title, fileName, pageCount, meta, bytes }) {
  const db = await openDb();
  const id = `${profileId}::${fileName}`;
  const record = {
    id,
    profileId,
    title,
    fileName,
    pageCount,
    meta: meta || null,
    sizeBytes: bytes.byteLength,
    savedAt: Date.now(),
    bytes: new Uint8Array(bytes),
  };
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(record);
    tx.oncomplete = () => resolve(record);
    tx.onerror = () => reject(tx.error);
  });
}

export async function listCbzForProfile(profileId) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const idx = tx.objectStore(STORE_NAME).index("by_profile");
    const req = idx.getAll(profileId);
    req.onsuccess = () => {
      const items = (req.result || [])
        .map(({ bytes, ...meta }) => meta)
        .sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
      resolve(items);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function loadCbzRecord(id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteCbzRecord(id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
