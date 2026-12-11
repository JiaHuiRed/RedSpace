import type { ClipboardItem } from "./island-clipboard"

export type ClipboardStorage = {
  load(): Promise<ClipboardItem[]>
  put(item: ClipboardItem): Promise<void>
  remove(id: string): Promise<void>
  clear(): Promise<void>
  close(): void
}

// Blobs stay in IndexedDB rather than being converted to base64 in localStorage.
// Opening the clipboard is the first operation that opens this database.
export function clipboardStorage(scope: string): ClipboardStorage {
  let opening: Promise<IDBDatabase> | undefined
  let closed = false
  function open() {
    return (opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === "undefined" || closed) return reject(new Error("storage unavailable"))
      const request = indexedDB.open("RedSpace.gui-v2.clipboard.v1", 1)
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore("items", { keyPath: "key" })
        store.createIndex("scope", "scope")
        store.createIndex("scopeCreated", ["scope", "created"])
      }
      request.onerror = () => reject(request.error)
      request.onblocked = () => reject(new Error("storage blocked"))
      request.onsuccess = () => {
        const database = request.result
        if (closed) {
          database.close()
          reject(new Error("storage closed"))
          return
        }
        database.onversionchange = () => database.close()
        resolve(database)
      }
    }))
  }
  async function write(action: (store: IDBObjectStore) => void) {
    const database = await open()
    return new Promise<void>((resolve, reject) => {
      const transaction = database.transaction("items", "readwrite")
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
      action(transaction.objectStore("items"))
    })
  }
  return {
    async load() {
      const database = await open()
      return new Promise<ClipboardItem[]>((resolve, reject) => {
        const items: ClipboardItem[] = []
        const request = database
          .transaction("items", "readonly")
          .objectStore("items")
          .index("scopeCreated")
          .openCursor(IDBKeyRange.bound([scope, 0], [scope, Number.MAX_SAFE_INTEGER]), "prev")
        request.onsuccess = () => {
          const cursor = request.result
          if (!cursor || items.length >= 32) {
            resolve(items)
            return
          }
          items.push(cursor.value.item)
          cursor.continue()
        }
        request.onerror = () => reject(request.error)
      })
    },
    put: (item) =>
      write((store) => {
        // The read and write share one transaction, so two windows cannot each
        // reserve the same remaining capacity. A rejected item stays in its window.
        const request = store.index("scope").getAll(IDBKeyRange.only(scope), 33)
        request.onsuccess = () => {
          const rows = request.result.filter((row) => row.item.id !== item.id)
          const size = (item.file?.size ?? 0) + new TextEncoder().encode(item.text ?? "").length
          if (rows.length >= 32 || rows.reduce((sum, row) => sum + row.size, size) > 24 * 1024 * 1024) {
            store.transaction.abort()
            return
          }
          store.put({ key: scope + "\0" + item.id, scope, created: item.created, size, item })
        }
      }),
    remove: (id) => write((store) => store.delete(scope + "\0" + id)),
    clear: () =>
      write((store) => {
        const request = store.index("scope").openKeyCursor(IDBKeyRange.only(scope))
        request.onsuccess = () => {
          const cursor = request.result
          if (!cursor) return
          store.delete(cursor.primaryKey)
          cursor.continue()
        }
      }),
    close() {
      closed = true
      void opening?.then(
        (database) => database.close(),
        () => {},
      )
    },
  }
}
