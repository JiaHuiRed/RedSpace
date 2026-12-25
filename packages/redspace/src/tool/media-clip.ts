import { execFile } from "node:child_process"
import path from "node:path"

type Range = { start?: number; end?: number; fps?: number; mode?: "audio" | "frames" | "both" }
type Attachment = { type: "file"; mime: string; url: string; filename: string }
type Track = {
  index: number
  codec_type: string
  codec_name?: string
  width?: number
  height?: number
  channels?: number
  sample_rate?: string
  disposition?: { attached_pic?: number }
}
type Probe = { format?: { duration?: string }; streams?: Track[] }

const formats = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,wav,mp3,flac,ogg,aac"
const cancelled = "Media read cancelled."
const oversized = "Media exceeds the 4 MiB attachment budget. Try a shorter interval, lower fps or a single mode."
let active = 0

export async function readMediaClip(
  file: string,
  range: Range | undefined,
  signal: AbortSignal,
): Promise<{ output: string; attachments: Attachment[] }> {
  if (signal.aborted) throw new Error(cancelled)
  if (!path.isAbsolute(file) || /^[\\/]{2}/.test(file)) throw new Error("Media requires a local absolute file.")
  const { start = 0, end: requested, fps, mode = "both" } = range ?? {}
  if (
    !Number.isFinite(start) ||
    start < 0 ||
    (requested !== undefined && (!Number.isFinite(requested) || requested <= start))
  )
    throw new Error("Use finite seconds with 0 <= start < end (exclusive).")
  if (fps !== undefined && (!Number.isFinite(fps) || fps <= 0 || fps > 8))
    throw new Error("Use 0 < fps <= 8 for frame sampling.")
  if (!["audio", "frames", "both"].includes(mode)) throw new Error("Use mode audio, frames or both.")
  if (active >= 2) throw new Error("Media decoders busy. Retry after another read finishes.")
  active++
  try {
    return await decode(file, { start, end: requested, fps, mode }, signal)
  } finally {
    active--
  }
}

async function decode(file: string, range: Range & { start: number }, signal: AbortSignal) {
  // Only self-contained demuxers; MOV external data references and absolute aliases are off by default.
  // prettier-ignore
  const limits = [
    "-max_alloc", "67108864", "-threads", "1", "-max_pixels", "16777216",
    "-protocol_whitelist", "file", "-format_whitelist", formats, "-max_streams", "32",
    "-probesize", "5000000", "-analyzeduration", "5000000",
  ]
  // prettier-ignore
  const probe = await run("ffprobe", [
    "-v", "error", ...limits, "-of", "json", "-show_entries",
    "format=duration:stream=index,codec_name,codec_type,width,height,sample_rate,channels:stream_disposition=attached_pic",
    "-i", file,
  ], 65536, signal)
  const info = parseProbe(probe.stdout)
  const duration = Number(info.format?.duration)
  const audio = info.streams?.find((s) => s.codec_type === "audio")
  const video = info.streams?.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic)
  if (!Number.isFinite(duration) || duration <= 0 || duration > 864000 || (!video && !audio))
    throw new Error("No supported media tracks with a known duration (up to 10 days).")
  const { start, mode } = range
  if (start >= duration) throw new Error(`Choose start before the media duration of ${duration}s.`)
  if (!audio && mode === "audio") throw new Error("No audio track. Use mode frames.")
  if (!video && mode === "frames") throw new Error("No video track. Use mode audio.")
  const frames = video && mode !== "audio"
  const cap = frames ? 30 : 60
  const end = Math.min(range.end ?? start + cap, duration)
  const length = end - start
  if (length > cap + 1e-9 || length < 0.001)
    throw new Error(`Read 0.001–${cap}s at once. Try end: ${Math.min(start + cap, duration)}.`)
  const fps = range.fps ?? Math.min(8, 8 / length)
  if (frames && length * fps > 8 + 1e-9)
    throw new Error(`Maximum 8 frames. Omit fps or shorten to end: ${start + 8 / fps}.`)
  // prettier-ignore
  const input = [
    "-nostdin", "-hide_banner", "-nostats", "-xerror", "-filter_threads", "1", ...limits,
    "-ss", start.toFixed(6), "-t", length.toFixed(6), "-i", file, "-map_metadata", "-1",
  ]
  const lines = [
    `Duration: ${duration}s. Coverage: [${start}, ${end}) seconds from media start.`,
    `Video: ${video ? `#${video.index} ${video.codec_name} ${video.width}x${video.height}` : "no track"}. ` +
      `Audio: ${audio ? `#${audio.index} ${audio.codec_name} ${audio.sample_rate} Hz, ${audio.channels} channels` : "no track"}.`,
  ]
  if (range.end !== undefined && range.end > duration) lines.push("End clipped to media duration.")
  if (end < duration) lines.push(`Partial read; continue with start: ${end}.`)
  const attachments: Attachment[] = []
  let budget = 4 * 1024 * 1024
  function attach(mime: string, filename: string, bytes: Buffer, detail: string) {
    const url = `data:${mime};base64,${bytes.toString("base64")}`
    budget -= url.length
    if (budget < 0) throw new Error(oversized)
    attachments.push({ type: "file", mime, filename, url })
    lines.push(`${filename}: ${detail}`)
  }
  if (audio && mode !== "frames") {
    // prettier-ignore
    const { stdout } = await run("ffmpeg", [
      "-v", "error", ...input, "-map", `0:${audio.index}`, "-ac", "1", "-ar", "16000",
      "-c:a", "pcm_s16le", "-bitexact", "-f", "wav", "pipe:1",
    ], 1920000 + 4096, signal)
    // A non-seekable WAV has placeholder RIFF and data lengths. Finalize them for strict readers.
    if (stdout.length <= 44 || stdout.toString("ascii", 36, 40) !== "data")
      throw new Error("No audio decoded in this interval. Try another range or mode frames.")
    stdout.writeUInt32LE(stdout.length - 8, 4)
    stdout.writeUInt32LE(stdout.length - 44, 40)
    attach("audio/wav", `audio-${start}s.wav`, stdout, `${(stdout.length - 44) / 32000}s PCM mono 16 kHz`)
    if (stdout.length - 44 < (length - 0.05) * 32000)
      lines.push("Decoded audio is shorter than the requested interval; missing samples do not imply silence.")
  }
  if (frames) {
    // Select real source frames, not duplicated CFR output. showinfo reports their post-seek PTS in microseconds.
    const filter = [
      `trim=end=${length.toFixed(6)}`,
      `select='gte(t*${Math.max(fps, 0.000001)},selected_n)'`,
      "scale='min(iw,960)':'min(ih,960)':force_original_aspect_ratio=decrease",
      "settb=AVTB",
      "showinfo=checksum=0",
    ].join(",")
    // prettier-ignore
    const { stdout, stderr } = await run("ffmpeg", [
      "-v", "info", ...input, "-map", `0:${video.index}`, "-vf", filter, "-fps_mode", "passthrough",
      "-frames:v", "8", "-threads", "1", "-c:v", "mjpeg", "-q:v", "6", "-f", "image2pipe", "pipe:1",
    ], Math.floor(budget * 0.75), signal)
    const times = [...stderr.toString().matchAll(/^\[Parsed_showinfo_\d+ @ [^\]]+\]\s+n:\s*\d+\s+pts:\s*(-?\d+)/gm)]
    const marker = Buffer.from([0xff, 0xd9])
    let offset = 0
    for (const match of times.slice(0, 8)) {
      const stop = stdout.indexOf(marker, offset) + 2
      const time = Number((start + Number(match[1]) / 1e6).toFixed(6))
      if (stop <= offset || time < start || time >= end) break
      attach("image/jpeg", `frame-${time}s.jpg`, stdout.subarray(offset, stop), `at ${time}s`)
      offset = stop
    }
    if (!offset || offset !== stdout.length)
      throw new Error("Cannot decode timestamped frames. Try another interval or mode audio.")
    if (times.length + 1e-9 < length * fps)
      lines.push("Fewer source frames were available than requested; no duplicates added.")
  }
  lines.push("For detail, read with media:{start,end,fps,mode}; audio, frames or both; up to 8 frames at <=8 fps.")
  return { output: lines.join("\n"), attachments }
}

function parseProbe(bytes: Buffer): Probe {
  try {
    const info = JSON.parse(bytes.toString())
    if (Array.isArray(info?.streams)) return info
  } catch {
    // Never include raw subprocess output in tool errors.
  }
  throw new Error("Invalid media metadata returned by ffprobe.")
}

function run(tool: "ffprobe" | "ffmpeg", args: string[], maxBuffer: number, signal: AbortSignal) {
  return new Promise<{ stdout: Buffer; stderr: Buffer }>((resolve, reject) => {
    if (signal.aborted) return reject(new Error(cancelled))
    const options = {
      signal,
      maxBuffer,
      timeout: 15000,
      killSignal: "SIGKILL" as const,
      windowsHide: true,
      encoding: "buffer" as const,
      env: { ...process.env, FFREPORT: undefined },
    }
    try {
      execFile(tool, args, options, (error, stdout, stderr) => {
        if (signal.aborted) return reject(new Error(cancelled))
        if (!error) return resolve({ stdout, stderr })
        if (error.code === "ENOENT") return reject(new Error(`Install ${tool} on PATH to read media.`))
        if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return reject(new Error(oversized))
        if (error.killed) return reject(new Error("Media decoding timed out. Try a shorter interval."))
        reject(new Error(`${tool} failed. Check media format and integrity.`))
      })
    } catch {
      reject(new Error(`Could not launch ${tool}. Check PATH.`))
    }
  })
}
