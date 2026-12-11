import type { FileContent } from "@redcode-ai/sdk/v2/client"
import type { ReadingPosition } from "./review-code"

type Content = { kind: "file"; value: FileContent } | { kind: "patch"; value: string }

// One mounted panel owns one server/directory/session scope. Content and reading
// positions have separate budgets, so evicting a large patch never loses a place.
export function createProjectReadingCache(budget = 8 * 1024 * 1024) {
  const contents = new Map<string, { content: Content; bytes: number }>()
  const positions = new Map<string, ReadingPosition>()
  let bytes = 0
  let version = 0
  const key = (source: string, path: string) => JSON.stringify([source, path])
  function get(source: string, path: string) {
    const id = key(source, path)
    const entry = contents.get(id)
    if (!entry) return
    contents.delete(id)
    contents.set(id, entry)
    return entry.content
  }
  function put(source: string, path: string, content: Content) {
    const id = key(source, path)
    const previous = contents.get(id)
    if (previous) bytes -= previous.bytes
    contents.delete(id)
    // Estimate retained UTF-16 strings, not just UTF-8 wire bytes. File cache
    // entries deliberately omit the unused diff/patch copies from FileContent.
    const size =
      2 * (id.length + (content.kind === "patch" ? content.value.length : content.value.content.length)) + 256
    if (size > budget) return
    while (contents.size && (bytes + size > budget || contents.size >= 32)) {
      const oldest = contents.keys().next().value!
      bytes -= contents.get(oldest)!.bytes
      contents.delete(oldest)
    }
    contents.set(id, { content, bytes: size })
    bytes += size
  }
  return {
    get version() {
      return version
    },
    position(source: string, path: string) {
      const id = key(source, path)
      const value = positions.get(id) ?? { top: 0, page: 0 }
      positions.delete(id)
      positions.set(id, value)
      if (positions.size > 128) positions.delete(positions.keys().next().value!)
      return value
    },
    file(path: string) {
      const entry = get("file", path)
      return entry?.kind === "file" ? entry.value : undefined
    },
    patch(source: string, path: string) {
      const entry = get(source, path)
      return entry?.kind === "patch" ? entry.value : undefined
    },
    saveFile(path: string, value: FileContent) {
      const { type, content, encoding, mimeType, truncated } = value
      put("file", path, { kind: "file", value: { type, content, encoding, mimeType, truncated } })
    },
    savePatch(source: string, path: string, value: string) {
      put(source, path, { kind: "patch", value })
    },
    invalidate() {
      version++
      contents.clear()
      bytes = 0
    },
    clear() {
      this.invalidate()
      positions.clear()
    },
  }
}

export type ProjectReadingCache = ReturnType<typeof createProjectReadingCache>
