import { inspectImageHeader } from "@/utils/soul-avatar-image"

export const GROUP_IMAGE_TYPES = "image/png,image/jpeg,image/webp"
export const GROUP_IMAGES = 4
export const GROUP_IMAGE_BYTES = 8 * 1024 * 1024

export function imageIDs(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > GROUP_IMAGES) return []
  return value.filter(id => typeof id === "string" && /^[0-9a-f-]{36}$/.test(id))
}

export async function groupImage(file: File) {
  const bytes = await file.arrayBuffer()
  const { mime, width, height } = inspectImageHeader(new Uint8Array(bytes))
  if (width * height > 32_000_000) throw new Error("Image too large")
  // Snapshot the bytes instead of retaining a file handle or a path on the user's machine.
  const blob = new Blob([bytes], { type: mime })
  if (typeof createImageBitmap === "function") (await createImageBitmap(blob)).close()
  return blob
}

// Each visible thumbnail owns its URL. Offscreen rows release their bytes and queued
// requests; even a fast scroll through many pages decodes at most two originals at once.
export function historyImages(load: (id: string, signal: AbortSignal) => Promise<string | Blob | undefined>) {
  const waiting = new Set<() => void>()
  let running = 0
  function pump() {
    while (running < 2 && waiting.size) {
      const job = waiting.values().next().value!
      waiting.delete(job)
      running++
      job()
    }
  }
  return (id: string, signal: AbortSignal) => new Promise<Blob | undefined>((resolve) => {
    const job = () => {
      void load(id, signal).then(value => {
        if (signal.aborted) return resolve(undefined)
        if (typeof value !== "string") return resolve(value)
        if (value.length > 4 * Math.ceil(GROUP_IMAGE_BYTES / 3) + 32) return resolve(undefined)
        const prefix = /^data:(image\/(?:png|jpeg|webp));base64,/.exec(value)
        if (!prefix) return resolve(undefined)
        const bytes = Uint8Array.from(atob(value.slice(prefix[0].length)), c => c.charCodeAt(0))
        const { mime, width, height } = inspectImageHeader(bytes)
        if (bytes.length > GROUP_IMAGE_BYTES || mime !== prefix[1] || width * height > 32_000_000) return resolve(undefined)
        resolve(new Blob([bytes], { type: mime }))
      }).catch(() => resolve(undefined)).finally(() => {
        running--
        pump()
      })
    }
    signal.addEventListener("abort", () => {
      if (waiting.delete(job)) resolve(undefined)
    }, { once: true })
    waiting.add(job)
    pump()
  })
}

// Only opaque IDs go in the room's localStorage snapshot. Keep the originals as Blobs
// so ordinary messages never re-encode old screenshots or consume the text draft quota.
export function groupImageStorage(room: string) {
  let opening: Promise<IDBDatabase> | undefined
  function open() {
    return opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("RedSpace.gui-v2.group-images.v1", 1)
      request.onupgradeneeded = () => request.result.createObjectStore("images")
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        request.result.onversionchange = () => request.result.close()
        resolve(request.result)
      }
    })
  }
  return {
    async read(ids: string[]) {
      const db = await open()
      const store = db.transaction("images").objectStore("images")
      return Promise.all(ids.map(id => new Promise<[string, Blob | undefined]>((resolve, reject) => {
        const request = store.get([room, id])
        request.onerror = () => reject(request.error)
        request.onsuccess = () => {
          const blob = request.result
          const valid = blob instanceof Blob && GROUP_IMAGE_TYPES.split(",").includes(blob.type) &&
            blob.size > 0 && blob.size <= GROUP_IMAGE_BYTES
          resolve([id, valid ? blob : undefined])
        }
      })))
    },
    async write(entries: [string, Blob | undefined][]) {
      const db = await open()
      return new Promise<void>((resolve, reject) => {
        const transaction = db.transaction("images", "readwrite")
        const store = transaction.objectStore("images")
        transaction.oncomplete = () => resolve()
        transaction.onabort = () => reject(transaction.error)
        for (const [id, blob] of entries) {
          // Concurrent recovery must never overwrite an original restored by another window.
          if (blob) store.add(blob, [room, id])
          else store.delete([room, id])
        }
      })
    },
    close() {
      void opening?.then(db => db.close(), () => {})
    },
  }
}
