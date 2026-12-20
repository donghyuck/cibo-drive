// The key only exists while this authenticated drive view is mounted. No
// credentials, content, action tokens or provider URLs go into IndexedDB.
type Stored = {
  expires: number;
  iv: Uint8Array<ArrayBuffer>;
  bytes: ArrayBuffer;
};
function openStore() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('cibo-folder-previews', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('folders');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
export function folderCache<T>() {
  const entries = new Map<string, { expires: number; id: string; value?: T }>();
  const database = openStore().catch(() => null);
  const key = globalThis.crypto?.subtle
    ?.generateKey({ name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt',
    ])
    .catch(() => null);
  const lifetime = 120_000;
  // Remove expired ciphertext left by a closed tab.
  void database
    .then((db) => {
      if (!db) return;
      const cursor = db
        .transaction('folders', 'readwrite')
        .objectStore('folders')
        .openCursor();
      cursor.onsuccess = () => {
        const row = cursor.result;
        if (!row) return;
        if (row.value.expires <= Date.now()) row.delete();
        row.continue();
      };
    })
    .catch(() => {});
  function drop(path: string) {
    const entry = entries.get(path);
    if (!entry) return;
    entries.delete(path);
    void database
      .then((db) =>
        db
          ?.transaction('folders', 'readwrite')
          .objectStore('folders')
          .delete(entry.id),
      )
      .catch(() => {});
  }
  return {
    has(path: string) {
      if ((entries.get(path)?.expires ?? 0) <= Date.now()) drop(path);
      return entries.has(path);
    },
    async read(path: string): Promise<T | undefined> {
      const entry = entries.get(path);
      if (!entry || entry.expires <= Date.now()) return;
      if (entry.value) return entry.value;
      try {
        const db = await database,
          secret = await key;
        if (!db || !secret) return;
        const record = await new Promise<Stored>((resolve, reject) => {
          const req = db
            .transaction('folders')
            .objectStore('folders')
            .get(entry.id);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        if (!record || record.expires <= Date.now()) return;
        const data = await crypto.subtle.decrypt(
          {
            name: 'AES-GCM',
            iv: record.iv,
            additionalData: new TextEncoder().encode(path),
          },
          secret,
          record.bytes,
        );
        if (entries.get(path) === entry)
          return JSON.parse(new TextDecoder().decode(data));
      } catch {
        /* A cache miss never blocks the live response. */
      }
    },
    async write(path: string, value: T) {
      drop(path);
      const entry = {
        expires: Date.now() + lifetime,
        id: globalThis.crypto?.randomUUID?.() ?? '',
        value,
      };
      entries.set(path, entry);
      if (entries.size > 32) drop(entries.keys().next().value!);
      for (const older of [...entries.values()].slice(0, -6))
        delete older.value;
      try {
        const db = await database,
          secret = await key;
        if (!db || !secret || !entry.id) return;
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const bytes = await crypto.subtle.encrypt(
          {
            name: 'AES-GCM',
            iv,
            additionalData: new TextEncoder().encode(path),
          },
          secret,
          new TextEncoder().encode(JSON.stringify(value)),
        );
        if (entries.get(path) === entry)
          db.transaction('folders', 'readwrite')
            .objectStore('folders')
            .put({ expires: entry.expires, iv, bytes }, entry.id);
      } catch {
        /* Memory-only fallback for private browsing. */
      }
    },
    clear() {
      for (const path of entries.keys()) drop(path);
    },
    close() {
      this.clear();
      void database.then((db) => db?.close());
    },
  };
}
