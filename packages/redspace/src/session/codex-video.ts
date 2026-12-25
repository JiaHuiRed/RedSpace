import path from "node:path"
import { constants, type BigIntStats } from "node:fs"
import { open, realpath, stat, type FileHandle } from "node:fs/promises"
import { CODEX_VIDEO_REFERENCE_MIME, isCodexVideoFile, isMediaReferenceMime } from "@redcode-ai/core/util/media-reference"
import { codexVideoTransport } from "@/plugin/codex"
import { readCodexVideo, type CodexVideoSource } from "@/provider/codex-video"
import { MessageV2 } from "./message-v2"

type Wire = Parameters<typeof readCodexVideo>[0]
type Login = ReturnType<typeof codexVideoTransport>
type Selection = {
  session: string
  message: string
  path: string
  used: boolean
  cached?: { source: CodexVideoSource; account: string; file: string; identity: BigIntStats }
}
export type VideoClip = {
  file: string
  range: Wire["range"]
  signal: AbortSignal
}
export type VideoRead = (input: VideoClip & {
  confirm: (file: string, size: number) => Promise<boolean>
}) => ReturnType<typeof readCodexVideo>

const again = "Select the video again in a new message to request a new upload."
const unavailable = "Codex video requires a local Code session with the official ChatGPT subscription and GPT-6.3 Astra."
const changed = "The selected video changed. " + again
const MAX_UPLOAD = 512 * 1024 * 1024

export function videoKey(file: string) {
  const normalized = path.normalize(file)
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

// A stored file part is only a hint. Link it back to the exact local submission,
// never to a bare path, a tool argument, an imported transcript or a fork.
export class VideoSelections {
  private readonly entries = new Map<string, Selection>()

  capture(parts: MessageV2.Part[]) {
    for (const part of parts) {
      if (part.type !== "file" || part.mime !== CODEX_VIDEO_REFERENCE_MIME) continue
      const ref = MessageV2.mediaReference(part)
      if (!ref || this.entries.has(part.id)) continue
      this.entries.set(part.id, { session: part.sessionID, message: part.messageID, path: ref.path, used: false })
      if (this.entries.size > 256) {
        const oldest = this.entries.keys().next().value
        if (oldest) this.entries.delete(oldest)
      }
    }
  }

  readers(session: string, parent: string, messages: MessageV2.WithParts[], login: Login) {
    const readers = new Map<string, VideoRead>()
    for (const { info, parts } of messages) {
      if (info.role !== "user" || info.sessionID !== session) continue
      for (const part of parts) {
        if (part.type !== "file" || !isMediaReferenceMime(part.mime)) continue
        const ref = MessageV2.mediaReference(part)
        if (!ref) continue
        const key = videoKey(ref.path)
        if (part.mime !== CODEX_VIDEO_REFERENCE_MIME) {
          readers.delete(key)
          continue
        }
        const entry = this.entries.get(part.id)
        readers.set(key, async (input) => {
          if (!login) throw new Error(unavailable)
          if (!entry || entry.session !== session || entry.message !== info.id || entry.path !== ref.path ||
              part.sessionID !== session || part.messageID !== info.id || this.entries.get(part.id) !== entry ||
              (!entry.cached && entry.message !== parent)) throw new Error(again)
          return read(entry, input, login)
        })
      }
    }
    return readers
  }
}

function sameFile(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs
}

async function checkFile(original: string, file: string, identity: BigIntStats, handle: FileHandle) {
  if (await realpath(original) !== file || !sameFile(identity, await stat(file, { bigint: true })) ||
      !sameFile(identity, await handle.stat({ bigint: true }))) throw new Error(changed)
}

async function checkFormat(handle: FileHandle, file: string) {
  const header = Buffer.alloc(4096)
  const { bytesRead } = await handle.read(header, 0, header.length, 0)
  const valid = /\.mp4$/i.test(file)
    ? bytesRead >= 16 && header.toString("latin1", 4, 8) === "ftyp" && header.readUInt32BE(0) >= 16
    : header.readUInt32BE(0) === 0x1a45dfa3 && header.subarray(0, bytesRead).includes(Buffer.from("4282847765626d", "hex"))
  if (!valid) throw new Error("Select an MP4 or WebM video with a matching file header.")
}

// Do not reopen the path after consent. In particular, do not transfer appended
// bytes or follow a replacement link while a signed upload is being negotiated.
function stream(handle: FileHandle, size: number, signal: AbortSignal) {
  let at = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      signal.throwIfAborted()
      const chunk = Buffer.alloc(Math.min(256 * 1024, size - at))
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, at)
      if (!bytesRead) throw new Error(changed)
      at += bytesRead
      controller.enqueue(chunk.subarray(0, bytesRead))
      if (at === size) controller.close()
    },
  })
}

async function read(entry: Selection, input: Parameters<VideoRead>[0], login: NonNullable<Login>) {
  const { file, signal, range } = input
  signal.throwIfAborted()
  const cached = entry.cached
  if (!cached && entry.used) throw new Error("No repeat upload. " + again)
  // Acquire the one-shot slot synchronously, before the first await. A rejection,
  // cancellation or ambiguous network failure must not restart this upload.
  entry.used = true
  const auth = await login().catch(() => undefined)
  if (!auth || (cached && auth.account !== cached.account)) throw new Error(unavailable)
  if (!isCodexVideoFile(file) || /^[\\/]{2}|[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(file) ||
      Buffer.byteLength(file) > 1024 || Buffer.byteLength(path.basename(file)) > 255)
    throw new Error("Codex video requires a regular local MP4 or WebM file.")
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const identity = await handle.stat({ bigint: true })
    const size = Number(identity.size)
    if (!identity.isFile() || size < 16 || size > MAX_UPLOAD) throw new Error("Choose a video up to 512 MiB.")
    if (cached && (cached.file !== file || !sameFile(identity, cached.identity))) throw new Error(changed)
    const verify = async () => {
      await checkFile(entry.path, file, identity, handle)
      await auth.check().catch(() => { throw new Error(unavailable) })
      signal.throwIfAborted()
    }
    await verify()
    if (!cached) {
      await checkFormat(handle, file)
      if (!await input.confirm(file, size)) throw new Error("Video upload declined. Do not retry or use another channel.")
      await verify()
    }
    const result = await readCodexVideo({
      signal,
      request: auth.request,
      source: cached?.source,
      upload: cached ? undefined : {
        name: path.basename(file),
        size,
        beforePut: verify,
        open: () => stream(handle, size, signal),
      },
      range,
      remember: (source) => { entry.cached = { source, account: auth.account, identity, file } },
    })
    await verify()
    return result
  } finally {
    await handle.close()
  }
}
