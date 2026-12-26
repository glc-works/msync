/**
 * Profile-isolated IndexedDB offline `.cbz` storage for MSync Web/PWA.
 * Stores raw `.cbz` archives scoped strictly by `profileId` so switching or locking
 * a private profile never exposes its offline chapters to another profile.
 */
const DB_NAME = "msync-offline-cbz-v1";
const STORE_NAME = "chapters";
const BACKUP_STORE_NAME = "backups";
const PROFILE_DATA_STORE = "profileData";

let cachedDbPromise = null;

function openDb() {
  if (cachedDbPromise) return cachedDbPromise;
  cachedDbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      cachedDbPromise = null;
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const req = indexedDB.open(DB_NAME, 3);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: "id" });
        store.createIndex("by_profile", "profileId", { unique: false });
      }
      if (!db.objectStoreNames.contains(BACKUP_STORE_NAME)) {
        const bstore = db.createObjectStore(BACKUP_STORE_NAME, { keyPath: "id" });
        bstore.createIndex("by_profile", "profileId", { unique: false });
      }
      if (!db.objectStoreNames.contains(PROFILE_DATA_STORE)) {
        db.createObjectStore(PROFILE_DATA_STORE, { keyPath: "key" });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        cachedDbPromise = null;
        try {
          db.close();
        } catch {
          // ignore
        }
      };
      db.onclose = () => {
        cachedDbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      cachedDbPromise = null;
      reject(req.error);
    };
  });
  return cachedDbPromise;
}

function listMetadataByProfileCursor(db, storeName, profileId) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const idx = tx.objectStore(storeName).index("by_profile");
    const range = typeof IDBKeyRange !== "undefined" ? IDBKeyRange.only(profileId) : profileId;
    const items = [];
    const req = idx.openCursor(range);
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) {
        items.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
        resolve(items);
        return;
      }
      const { bytes: _discardedBytes, ...meta } = cursor.value || {};
      items.push(meta);
      cursor.continue();
    };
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
  return listMetadataByProfileCursor(db, STORE_NAME, profileId);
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

export async function saveAutoBackupForProfile(profileId, { fileName, workCount, bytes, reason = "auto" }) {
  const db = await openDb();
  const savedAt = Date.now();
  const id = `${profileId}::backup::${savedAt}::${Math.random().toString(36).slice(2, 6)}`;
  const record = {
    id,
    profileId,
    fileName,
    workCount: Number(workCount) || 0,
    reason,
    sizeBytes: bytes.byteLength,
    savedAt,
    bytes: new Uint8Array(bytes),
  };
  return new Promise((resolve, reject) => {
    const tx = db.transaction(BACKUP_STORE_NAME, "readwrite");
    tx.objectStore(BACKUP_STORE_NAME).put(record);
    tx.oncomplete = () => resolve(record);
    tx.onerror = () => reject(tx.error);
  });
}

export async function listAutoBackupsForProfile(profileId) {
  const db = await openDb();
  return listMetadataByProfileCursor(db, BACKUP_STORE_NAME, profileId);
}

export async function loadAutoBackupRecord(id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(BACKUP_STORE_NAME, "readonly");
    const req = tx.objectStore(BACKUP_STORE_NAME).get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteAutoBackupRecord(id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(BACKUP_STORE_NAME, "readwrite");
    tx.objectStore(BACKUP_STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function putProfileDataRecord(key, value) {
  const db = await openDb();
  const record = {
    key: String(key),
    value,
    updatedAtMs: Date.now(),
  };
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PROFILE_DATA_STORE, "readwrite");
    tx.objectStore(PROFILE_DATA_STORE).put(record);
    tx.oncomplete = () => resolve(record);
    tx.onerror = () => reject(tx.error);
  });
}

export async function getProfileDataRecord(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PROFILE_DATA_STORE, "readonly");
    const req = tx.objectStore(PROFILE_DATA_STORE).get(String(key));
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteProfileDataRecord(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PROFILE_DATA_STORE, "readwrite");
    tx.objectStore(PROFILE_DATA_STORE).delete(String(key));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}


