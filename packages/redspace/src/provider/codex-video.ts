import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js"
import { z } from "zod"
import { fetchWithProxy } from "@/util/proxy"
import { ASTRA_MEDIA_MODEL as model } from "./astra-media"

export type CodexVideoSource = {
  ref: string
  duration: number
  width: number
  height: number
  fps: number | null
  audio: boolean
}

type Input = {
  request: (url: string, init: RequestInit) => Promise<Response>
  source?: CodexVideoSource
  upload?: { name: string; size: number; beforePut?: () => Promise<void>; open: () => ReadableStream<Uint8Array> }
  remember: (source: CodexVideoSource) => void
  range?: { start?: number; end?: number; fps?: number; mode?: "both" | "frames" | "audio" }
  signal: AbortSignal
}
type Attachment = { type: "file"; mime: string; url: string; filename: string }

const backend = "https://chatgpt.com/backend-api"
const turn = { "x-codex-turn-metadata": { model } }
const metadata = "video_understanding.get_metadata"
const view = "video_understanding.video_view"
const mib = 1024 * 1024
const toolSchema = z.object({
  name: z.enum([metadata, view]),
  _meta: z.object({
    connector_id: z.string().min(1).max(256),
    _codex_apps: z.looseObject({ resource_uri: z.string().min(1).max(2048) }),
    "openai/fileParams": z.array(z.string()).nullish(),
  }),
})
type VideoTool = z.infer<typeof toolSchema>
// Apps sends structuredContent: null for unstructured media results.
const resultSchema = CallToolResultSchema.extend({
  structuredContent: CallToolResultSchema.shape.structuredContent.nullable(),
})

class VideoError extends Error {}

export async function readCodexVideo(
  input: Input,
  put = fetchWithProxy,
): Promise<{ output: string; attachments: Attachment[] }> {
  const { start = 0, end: requested, fps: rate, mode = "both" } = input.range ?? {}
  if (
    !Number.isFinite(start) ||
    start < 0 ||
    (requested !== undefined && (!Number.isFinite(requested) || requested <= start))
  )
    throw new VideoError("Use finite seconds with 0 <= start < end (exclusive).")
  if (rate !== undefined && (!Number.isFinite(rate) || rate <= 0 || rate > 60))
    throw new VideoError("Use 0 < fps <= 60 for frame sampling.")
  if (!["audio", "frames", "both"].includes(mode)) throw new VideoError("Use mode audio, frames or both.")

  const client = new Client({ name: "RedSpace", version: "1.0" })
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(6 * 60_000)])
  const endpoint = `${backend}/ps/mcp`
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { "X-OpenAI-Product-Sku": "codex" } },
    fetch: async (_, init) => {
      signal.throwIfAborted()
      const response = await input.request(endpoint, {
        ...init,
        redirect: "error",
        signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
      })
      return bounded(response, 10 * mib)
    },
  })
  async function call(tool: VideoTool, args: Record<string, unknown>) {
    signal.throwIfAborted()
    const callId = randomUUID()
    const apps: Record<string, unknown> = { ...tool._meta._codex_apps }
    delete apps.root_turn_id
    const result = await client.request(
      {
        method: "tools/call",
        params: {
          name: tool.name,
          arguments: args,
          _meta: { ...turn, callId, _codex_apps: { ...apps, call_id: callId } },
        },
      },
      resultSchema,
      { signal },
    )
    if (result.isError) throw new VideoError("Codex video returned an invalid result. Try a shorter interval.")
    const structured = result.structuredContent
    if (tool.name === metadata && structured && Object.keys(structured).length) return { info: structured, media: [] }
    const [first, ...media] = result.content
    if (first?.type !== "text" && structured && tool.name === view) return { info: structured, media: result.content }
    if (first?.type !== "text" || first.text.length > 65536)
      throw new VideoError("Codex video returned an invalid result. Try a shorter interval.")
    return { info: JSON.parse(first.text) as unknown, media }
  }
  let stage = "discovery"
  try {
    signal.throwIfAborted()
    await client.connect(transport, { signal })
    const tools = await discover(client, signal)
    let source = input.source
    if (!source) {
      stage = "upload"
      const path = await uploadVideo(input, put, tools.get, signal)
      stage = "metadata"
      const result = await call(tools.get, { path })
      const info = z
        .object({
          source_ref: z.literal(`sediment://${path.file_id}`),
          duration_seconds: z.number().positive().max(864000),
          width: z.int().positive().max(65536),
          height: z.int().positive().max(65536),
          source_fps: z.number().positive().max(10000).nullish(),
          has_audio: z.boolean(),
        })
        .parse(result.info)
      source = {
        ref: info.source_ref,
        duration: info.duration_seconds,
        width: info.width,
        height: info.height,
        fps: info.source_fps ?? null,
        audio: info.has_audio,
      }
      signal.throwIfAborted()
      input.remember(source)
    }
    stage = "read"
    if (start >= source.duration) throw new VideoError(`Choose start before the media duration of ${source.duration}s.`)
    if (!source.audio && mode === "audio") throw new VideoError("No audio track. Use mode frames.")
    const frames = mode !== "audio"
    const audio = source.audio && mode !== "frames"
    const cap = frames ? 30 : 60
    const end = Math.min(requested ?? start + cap, source.duration)
    const length = end - start
    if (length > cap + 1e-9 || length < 0.001)
      throw new VideoError(`Read 0.001–${cap}s at once. Try end: ${Math.min(start + cap, source.duration)}.`)
    const fps = rate ?? Math.min(4, 24 / length)
    if (frames && length * fps > 24 + 1e-9)
      throw new VideoError(`Maximum 24 frames. Omit fps or shorten to end: ${start + 24 / fps}.`)
    const args = {
      source_ref: source.ref,
      start,
      end,
      fps,
      modalities: frames && audio ? ["frames", "audio"] : frames ? ["frames"] : ["audio"],
      resolution: Math.min(360, source.width, source.height),
    }
    const images: Attachment[] = []
    const sounds: Attachment[] = []
    const seen = new Set<string>()
    let cursor: string | undefined
    let remaining = 8 * mib
    do {
      const result = await call(tools.read, { ...args, cursor })
      const page = z
        .object({
          source_ref: z.literal(source.ref).optional(),
          next_cursor: z.string().min(1).max(4096).nullish(),
        })
        .parse(result.info)
      const previous = images.length + sounds.length
      let label = ""
      for (const part of result.media) {
        if (part.type === "text") {
          label = part.text.length <= 80 ? part.text.trim() : ""
          continue
        }
        const image = part.type === "image" && part.mimeType === "image/png" && frames
        const sound = part.type === "audio" && part.mimeType === "audio/wav" && audio
        if (!image && !sound) throw new VideoError("Unexpected Codex video media.")
        const url = `data:${part.mimeType};base64,${part.data}`
        remaining -= url.length
        if (remaining < 0 || (sound && url.length > 4 * mib))
          throw new VideoError("Codex video exceeds the attachment budget. Shorten the interval or lower fps.")
        const bytes = Buffer.from(part.data, "base64")
        if (
          bytes.toString("base64") !== part.data ||
          (image
            ? bytes.length < 24 || bytes.toString("hex", 0, 8) !== "89504e470d0a1a0a"
            : bytes.length <= 44 ||
              bytes.toString("latin1", 0, 4) !== "RIFF" ||
              bytes.toString("latin1", 8, 12) !== "WAVE")
        )
          throw new VideoError("Invalid Codex video data.")
        const target = image ? images : sounds
        if (target.length >= (image ? 24 : 4)) throw new VideoError("Too many Codex video attachments.")
        const time = mediaTime(label, image, start, end)
        label = ""
        const estimate = image ? start + images.length / fps : start
        const approx = estimate < end && (image || !sounds.length) ? Number(estimate.toFixed(6)) : undefined
        const tag = time !== undefined ? `-${time}s` : approx !== undefined ? `-est-${approx}s` : ""
        const filename = image ? `frame-${images.length + 1}${tag}.png` : `audio-${sounds.length + 1}${tag}.wav`
        target.push({ type: "file", mime: part.mimeType, url, filename })
      }
      if (previous === images.length + sounds.length) throw new VideoError("Codex video returned an empty page.")
      cursor = page.next_cursor ?? undefined
      if (cursor && (seen.has(cursor) || seen.size >= 7)) throw new VideoError("Incomplete Codex video pagination.")
      if (cursor) seen.add(cursor)
    } while (cursor)
    if ((frames && !images.length) || (audio && !sounds.length))
      throw new VideoError("Missing requested Codex video media. Try a shorter interval or a single mode.")
    const lines = [
      `Duration: ${source.duration}s. Requested interval: [${start}, ${end}) seconds from media start.`,
      `Video: ${source.width}x${source.height}${source.fps ? ` at ${source.fps} fps` : ""}. Audio: ${source.audio ? "present" : "no track"}.`,
    ]
    if (requested !== undefined && requested > source.duration) lines.push("End clipped to media duration.")
    if (end < source.duration) lines.push(`Partial read; continue with start: ${end}.`)
    if (audio) lines.push(`${sounds.length} WAV segment(s) in order.`)
    if (frames) {
      lines.push(`${images.length} frames in order; requested ${fps} fps.`)
      if (images.length + 1e-9 < length * fps)
        lines.push("Fewer frames returned than requested; coverage may be incomplete.")
    }
    const attachments = [...sounds, ...images]
    lines.push(`Files: ${attachments.map((item) => item.filename).join(", ")}.`)
    if (attachments.some((item) => item.filename.includes("-est-")))
      lines.push(
        "Times marked est are approximate: frame i uses start + i / fps (zero-based); audio uses requested start.",
      )
    signal.throwIfAborted()
    return { output: lines.join("\n"), attachments }
  } catch (error) {
    if (input.signal.aborted) throw new Error("Media read cancelled.")
    if (signal.aborted) throw new Error("Codex video timed out.")
    if (error instanceof VideoError) throw error
    // SDK, fetch and validation errors can contain signed URLs, refs or entire payloads.
    throw new Error(`Codex video ${stage} failed.`)
  } finally {
    await client.close().catch(() => {})
  }
}

function mediaTime(label: string, image: boolean, start: number, end: number) {
  // Never pass through free-form labels, even if they contain a valid time.
  const match =
    /^(?:(frame|audio)(?:\s+#?\d{1,3}(?=\s*(?:at|:|@)))?\s*(?:at|:|@)?\s*)?(?:t=)?(\d{1,6}(?:\.\d{1,6})?)\s*s(?:ec(?:onds?)?)?$/i.exec(
      label,
    )
  if (!match || (match[1] && match[1].toLowerCase() !== (image ? "frame" : "audio"))) return
  const seconds = Number(match[2])
  if (seconds >= start && seconds < end) return seconds
}

// Cap decoded HTTP bytes before the SDK buffers JSON or an entire SSE event.
function bounded(response: Response, remaining: number) {
  if (!response.body) return response
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        remaining -= chunk.byteLength
        if (remaining < 0) throw new VideoError("Codex video response too large. Read a shorter interval.")
        controller.enqueue(chunk)
      },
    }),
  )
  return new Response(body, { status: response.status, headers: response.headers })
}

async function discover(client: Client, signal: AbortSignal) {
  const found = new Map<string, VideoTool>()
  let cursor: string | undefined
  for (let page = 0; page < 18; page++) {
    const list = await client.request(
      { method: "tools/list", params: { _meta: turn, cursor } },
      z.object({ tools: z.array(z.unknown()), nextCursor: z.string().max(4096).nullish() }),
      { signal },
    )
    for (const entry of list.tools) {
      const tool = toolSchema.safeParse(entry)
      if (!tool.success) continue
      const action = tool.data._meta._codex_apps.resource_uri.replace(/\/+$/, "").split("/").at(-1)
      if (action === tool.data.name.split(".")[1]) found.set(tool.data.name, tool.data)
    }
    const get = found.get(metadata)
    const read = found.get(view)
    const params = get?._meta["openai/fileParams"]
    if (
      get &&
      read &&
      get._meta.connector_id === read._meta.connector_id &&
      params?.length === 1 &&
      params[0] === "path"
    )
      return { get, read }
    if (!list.nextCursor || list.nextCursor === cursor) break
    cursor = list.nextCursor
  }
  throw new VideoError("Codex video tools are unavailable for this account.")
}

async function uploadVideo(input: Input, put: typeof fetchWithProxy, tool: VideoTool, signal: AbortSignal) {
  const file = input.upload
  if (!file) throw new VideoError("Missing video upload.")
  async function post(path: string, body: object) {
    signal.throwIfAborted()
    const response = await input.request(`${backend}/files${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal,
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new VideoError("Codex video upload request failed.")
    }
    return bounded(response, 64 * 1024).json()
  }
  const created = z
    .object({
      file_id: z.string().regex(/^file_[a-zA-Z0-9_-]{1,128}$/),
      upload_url: z.string().max(16384),
      upload_headers: z.record(z.string(), z.string()).nullish(),
    })
    .parse(
      await post("", {
        file_name: file.name,
        file_size: file.size,
        use_case: "codex",
        codex_connector_id: tool._meta.connector_id,
        codex_action_name: "get_metadata",
        codex_model: model,
      }),
    )
  const url = new URL(created.upload_url)
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    ![".chatgpt.com", ".oaiusercontent.com", ".openai.com", ".blob.core.windows.net"].some((suffix) =>
      url.hostname.endsWith(suffix),
    )
  )
    throw new VideoError("Untrusted Codex video upload destination.")
  const headers = new Headers()
  for (const [name, value] of Object.entries(created.upload_headers ?? {})) {
    if (/^(x-ms-[\w-]+|content-type|content-md5)$/i.test(name)) headers.set(name, value)
  }
  headers.set("x-ms-blob-type", "BlockBlob")
  headers.set("x-ms-client-request-id", randomUUID())
  headers.set("content-length", String(file.size))
  signal.throwIfAborted()
  await file.beforePut?.()
  signal.throwIfAborted()
  const init = {
    method: "PUT",
    headers,
    body: file.open(),
    duplex: "half",
    credentials: "omit",
    redirect: "error",
    signal,
  } as const
  const response = await put(url.href, init)
  await response.body?.cancel()
  if (!response.ok) throw new VideoError("Codex video transfer failed.")
  for (let attempt = 0; attempt < 120; attempt++) {
    const result = z
      .object({
        status: z.string(),
        file_id: z.literal(created.file_id).nullish(),
        file_size_bytes: z.literal(file.size).nullish(),
        download_url: z.string().max(16384).nullish(),
        mime_type: z.string().max(128).nullish(),
      })
      .parse(await post(`/${created.file_id}/uploaded`, {}))
    if (result.status === "success" && result.download_url) {
      const download = new URL(result.download_url)
      if (download.protocol !== "https:" || download.username || download.password)
        throw new VideoError("Untrusted Codex video download destination.")
      return {
        file_name: file.name,
        file_id: created.file_id,
        download_url: result.download_url,
        mime_type: result.mime_type ?? undefined,
      }
    }
    if (result.status !== "retry") break
    await delay(250, undefined, { signal })
  }
  throw new VideoError("Codex video upload was not finalized.")
}
