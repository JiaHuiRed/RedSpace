import { randomUUID } from "node:crypto"
import { open, readdir, realpath } from "node:fs/promises"
import { basename, isAbsolute, join, relative, sep } from "node:path"
import { Readable } from "node:stream"
import { lyricKey, lyricLimit, musicMime, type MusicFolder } from "@redcode-ai/app/music-files"

export const musicScheme = "redspace-music"
export type MusicRoot = { id: string; path: string }

async function scan(root: MusicRoot): Promise<MusicFolder> {
  const folder: MusicFolder = { id: root.id, name: basename(root.path) || root.path, tracks: [] }
  const pending = [""]
  while (pending.length) {
    const parent = pending.pop()!
    try {
      const entries = await readdir(join(root.path, parent), { withFileTypes: true })
      const lyrics = new Map(
        entries
          .filter((entry) => entry.isFile() && /\.lrc$/i.test(entry.name))
          .map((entry) => [lyricKey(entry.name), entry.name]),
      )
      const urlFor = (path: string) =>
        musicScheme + "://library/" + root.id + "/" + path.split("/").map(encodeURIComponent).join("/")
      for (const entry of entries) {
        const path = parent ? parent + "/" + entry.name : entry.name
        if (entry.isDirectory()) pending.push(path)
        if (entry.isFile() && musicMime(entry.name)) {
          const lyric = lyrics.get(lyricKey(entry.name))
          folder.tracks.push({
            path,
            url: urlFor(path),
            ...(lyric && { lyrics: urlFor(parent ? parent + "/" + lyric : lyric) }),
          })
        }
      }
    } catch {
      if (!parent) folder.unavailable = true
    }
  }
  return folder
}

function byteRange(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header)
  if (!match || (!match[1] && !match[2])) return
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1
  if (start <= end && Number.isSafeInteger(start) && Number.isSafeInteger(end)) return { start, end }
}

export function createMusicLibrary(read: () => MusicRoot[], save: (roots: MusicRoot[]) => void) {
  async function grantedPath(value: string, lyrics = false) {
    const url = new URL(value)
    const [, id, ...parts] = url.pathname.split("/").map(decodeURIComponent)
    const root = read().find((item) => item.id === id)
    if (
      !root ||
      url.protocol !== musicScheme + ":" ||
      url.host !== "library" ||
      !parts.length ||
      parts.some(
        (part) =>
          !part ||
          part === "." ||
          part === ".." ||
          part.includes("/") ||
          part.includes("\0") ||
          (sep === "\\" && /[\\:]/.test(part)),
      )
    )
      return
    const path = await realpath(join(root.path, ...parts))
    const inside = relative(root.path, path)
    if (!inside || inside === ".." || inside.startsWith(".." + sep) || isAbsolute(inside)) return
    if (lyrics ? /\.lrc$/i.test(path) : musicMime(path)) return path
  }
  return {
    list: () => Promise.all(read().map(scan)),
    async add(directory: string) {
      const path = await realpath(directory)
      const roots = read()
      const existing = roots.find((root) => relative(root.path, path) === "")
      const root = existing ?? { id: randomUUID(), path }
      if (!existing) save([...roots, root])
      return scan(root)
    },
    remove(id: string) {
      save(read().filter((root) => root.id !== id))
    },
    async lyrics(url: string) {
      try {
        const path = await grantedPath(url, true)
        if (!path) return
        const file = await open(path, "r")
        try {
          const stat = await file.stat()
          if (!stat.isFile() || stat.size > lyricLimit) return
          const buffer = Buffer.alloc(stat.size)
          const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
          return new Uint8Array(buffer.subarray(0, bytesRead))
        } finally {
          await file.close()
        }
      } catch {
        return
      }
    },
    async serve(request: Request): Promise<Response> {
      if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 })
      try {
        const path = await grantedPath(request.url)
        if (!path) return new Response(null, { status: 404 })
        const mime = musicMime(path)!
        const file = await open(path, "r")
        let handedOff = false
        try {
          const stat = await file.stat()
          if (!stat.isFile()) return new Response(null, { status: 404 })
          const range = request.headers.get("range")
          const slice = range ? byteRange(range, stat.size) : undefined
          if (range && !slice)
            return new Response(null, { status: 416, headers: { "Content-Range": "bytes */" + stat.size } })
          const headers = new Headers({
            "Content-Type": mime,
            "Accept-Ranges": "bytes",
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
          })
          headers.set("Content-Length", String(slice ? slice.end - slice.start + 1 : stat.size))
          if (slice) headers.set("Content-Range", "bytes " + slice.start + "-" + slice.end + "/" + stat.size)
          const init = { status: slice ? 206 : 200, headers }
          if (request.method === "HEAD" || !stat.size) return new Response(null, init)
          const stream = file.createReadStream({ ...slice, signal: request.signal, autoClose: true })
          handedOff = true
          return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array<ArrayBuffer>>, init)
        } finally {
          if (!handedOff) await file.close()
        }
      } catch {
        return new Response(null, { status: 404 })
      }
    },
  }
}
