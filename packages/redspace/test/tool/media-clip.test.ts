import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import path from "node:path"
import { readMediaClip } from "../../src/tool/media-clip"
import { imageHeaderSize } from "../../src/util/media"
import { tmpdir } from "../fixture/fixture"

const decode = test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))
const signal = new AbortController().signal

test("rejects invalid media intervals, URLs and cancellation before launching", async () => {
  const file = path.resolve("unused.mp4")
  for (const range of [{ start: NaN }, { end: Infinity }, { start: -1 }, { start: 1, end: 1 }, { fps: 9 }, { fps: 0 }])
    await expect(readMediaClip(file, range, signal)).rejects.toThrow(/start|fps/)
  await expect(readMediaClip("https://example.invalid/video", undefined, signal)).rejects.toThrow("local")
  await expect(readMediaClip(file, undefined, AbortSignal.abort())).rejects.toThrow("cancelled")
})

decode("rejects disguised playlists and corrupt files without exposing paths", async () => {
  await using dir = await tmpdir()
  const file = path.join(dir.path, "private.mp4")
  for (const text of ["baddata", "ffconcat version 1.0\nfile 'other.wav'\n"]) {
    await Bun.write(file, text)
    await expect(readMediaClip(file, undefined, signal)).rejects.toThrow(
      /^ffprobe failed\. Check media format and integrity\.$/,
    )
  }
})

decode("reads a bounded real clip, aligns ordered JPEGs to source seconds and returns finalized WAV", async () => {
  await using dir = await tmpdir()
  const file = path.join(dir.path, "video & sound.mp4")
  // prettier-ignore
  execFileSync("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=1024x512:rate=8:duration=2",
    "-f", "lavfi", "-i", "sine=duration=2", "-c:v", "mpeg4", "-c:a", "aac", file,
  ], { timeout: 10000 })
  const result = await readMediaClip(file, { start: 0.5, end: 1.5, fps: 2 }, signal)
  expect(result.output).toContain("[0.5, 1.5)")
  expect(result.attachments.map((a) => a.filename)).toEqual(["audio-0.5s.wav", "frame-0.5s.jpg", "frame-1s.jpg"])
  for (const part of result.attachments) {
    expect(result.output).toContain(part.filename)
    expect(part.url.startsWith(`data:${part.mime};base64,`)).toBe(true)
    const data = Buffer.from(part.url.split(",")[1], "base64")
    if (part.mime === "image/jpeg") {
      expect(imageHeaderSize(data)).toMatchObject({ width: 960, height: 480 })
      continue
    }
    expect(data.toString("ascii", 0, 4)).toBe("RIFF")
    expect(data.readUInt16LE(22)).toBe(1)
    expect(data.readUInt32LE(24)).toBe(16000)
    expect(data.readUInt32LE(40)).toBe(data.length - 44)
    expect(data.length).toBe(32044)
    expect(data.subarray(44).some(Boolean)).toBe(true)
  }
  const full = await readMediaClip(file, undefined, signal)
  expect(full.attachments).toHaveLength(9)
  expect(full.attachments.reduce((n, a) => n + a.url.length, 0)).toBeLessThanOrEqual(4 * 1024 * 1024)
  await expect(readMediaClip(file, { fps: 8 }, signal)).rejects.toThrow("8 frames")
  await expect(readMediaClip(file, { start: 2 }, signal)).rejects.toThrow("duration")
  const controller = new AbortController()
  const pending = readMediaClip(file, undefined, controller.signal)
  controller.abort()
  await expect(pending).rejects.toThrow("cancelled")
})

decode("video-only preview uses actual source times without upscaling or inventing audio", async () => {
  await using dir = await tmpdir()
  const file = path.join(dir.path, "video.mkv")
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=size=96x48:rate=2:duration=31", "-c:v", "mpeg4", file], {
    timeout: 10000,
  })
  const result = await readMediaClip(file, undefined, signal)
  expect(result.output).toContain("Audio: no track")
  expect(result.output).toContain("continue with start: 30")
  expect(result.attachments).toHaveLength(8)
  const clip = await readMediaClip(file, { start: 1.1, end: 2, fps: 8, mode: "frames" }, signal)
  expect(clip.attachments.map((a) => a.filename)).toEqual(["frame-1.5s.jpg"])
  const bytes = Buffer.from(clip.attachments[0].url.split(",")[1], "base64")
  expect(imageHeaderSize(bytes)).toMatchObject({ width: 96, height: 48 })
  await expect(readMediaClip(file, { mode: "audio" }, signal)).rejects.toThrow("No audio")
})

decode("caps audio-only previews and rejects absent tracks and oversized explicit requests", async () => {
  await using dir = await tmpdir()
  const file = path.join(dir.path, "audio.wav")
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=duration=61:sample_rate=8000", file], {
    timeout: 10000,
  })
  const result = await readMediaClip(file, undefined, signal)
  expect(result.attachments.map((a) => a.mime)).toEqual(["audio/wav"])
  expect(result.output).toContain("continue with start: 60")
  await expect(readMediaClip(file, { mode: "frames" }, signal)).rejects.toThrow("No video")
  await expect(readMediaClip(file, { end: 61 }, signal)).rejects.toThrow("60s")
})
