import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { CODEX_VIDEO_REFERENCE_MIME, MEDIA_REFERENCE_MIME } from "@redcode-ai/core/util/media-reference"
import { tmpdir } from "../../../fixture/fixture"
import {
  attachmentPart,
  attachmentVirtualText,
  mediaLabel,
  mediaMention,
  pastedMedia,
  toggleVideoChannel,
  videoChannels,
} from "../../../../src/cli/cmd/tui/component/prompt/attachment"
import { appendDraftChunk, appendDraftText } from "../../../../src/cli/cmd/tui/component/prompt/draft"
import { normalizePastedPath } from "../../../../src/cli/cmd/tui/component/prompt/paste-path"

test("a dropped recording survives draft relocation as an escaped file reference", async () => {
  await using tmp = await tmpdir()
  const filename = "录音 #10%.MP4"
  const filepath = path.join(tmp.path, filename)
  await Bun.write(filepath, "")
  const file = await pastedMedia(normalizePastedPath(`"${filepath}"`)!, true)
  if (!file) throw new Error("Expected video reference")
  expect(fileURLToPath(file.url)).toBe(filepath)
  expect(file.url).toContain("%20%2310%25.MP4")
  expect(file).toEqual({ filename, filepath, mime: MEDIA_REFERENCE_MIME, url: file.url })
  expect(await pastedMedia(normalizePastedPath(file.url)!, true)).toEqual(file)
  const virtual = attachmentVirtualText([], file)
  expect(virtual).toBe("[Video 1]")
  const draft = appendDraftChunk(appendDraftText(undefined, "see "), { virtual, part: attachmentPart(file, virtual) })
  expect(draft.prompt.input).toBe("see [Video 1] ")
  expect(draft.prompt.parts[0]).toMatchObject({
    type: "file",
    url: file.url,
    mime: MEDIA_REFERENCE_MIME,
    filename,
    source: { type: "file", path: filepath, text: { start: 4, end: 13, value: virtual } },
  })
  expect(attachmentVirtualText(draft.prompt.parts, file)).toBe("[Video 2]")
  expect(await pastedMedia(filepath, false)).toBeUndefined()
})

test("mentions retain the alias and resolved URL; attachment counters are independent", async () => {
  await using tmp = await tmpdir()
  const filepath = path.join(tmp.path, "a #1.wav")
  const alias = "ref/a #1.wav"
  const mention = mediaMention(filepath, alias, true)
  if (!mention) throw new Error("Expected audio mention")
  expect(mention.filename).toBe(alias)
  expect(mention.part.source.path).toBe(alias)
  expect(fileURLToPath(mention.part.url)).toBe(filepath)
  expect(mediaLabel(mention.part)).toBe("Audio")
  const parts = [mention.part]
  expect(attachmentVirtualText(parts, mention.part)).toBe("[Audio 2]")
  expect(attachmentVirtualText(parts, { ...mention.part, filename: "x.mov" })).toBe("[Video 1]")
  for (const [mime, label] of [["image/png", "Image"], ["application/pdf", "PDF"]]) {
    const file = { mime, filename: "clipboard", url: `data:${mime};base64,QQ==` }
    const virtual = attachmentVirtualText(parts, file)
    expect(virtual).toBe(`[${label} 1]`)
    expect(attachmentPart(file, virtual).url).toBe(file.url)
  }
  expect(mediaMention(filepath, alias, false)).toBeUndefined()
  expect(mediaMention(filepath + "/", alias + "/", true)).toBeUndefined()
})

test("missing files, directories, relative paths and remote URLs remain ordinary text", async () => {
  await using tmp = await tmpdir()
  const dir = path.join(tmp.path, "dir.mp3")
  await mkdir(dir)
  for (const filepath of [dir, path.join(tmp.path, "missing.mp4"), "clip.mp4", "https://example.org/music.wav"]) {
    expect(await pastedMedia(filepath, true)).toBeUndefined()
  }
})

test("video channels follow individual references without changing history, offsets or numbering", () => {
  const file = { mime: MEDIA_REFERENCE_MIME, filename: "a.MP4", url: "file:///a.MP4" }
  const first = attachmentPart(file, "[Video 1]", 4)
  const second = attachmentPart({ ...file, filename: "b.webm", url: "file:///b.webm" }, "@ref/b.webm [Video]", 14)
  const parts = [
    first,
    attachmentPart({ ...file, filename: "other.mov" }, "[Video 2]"),
    second,
    attachmentPart({ ...file, mime: "video/mp4" }, "ordinary file"),
    attachmentPart({ ...file, filename: "audio.wav" }, "[Audio 1]"),
  ]
  const choices = videoChannels(parts)
  expect(choices.map((item) => item.label)).toEqual(["[Video 1] a.MP4", "@ref/b.webm [Video]"])
  const changed = toggleVideoChannel(parts, choices[1]!)!
  expect(changed).toEqual(parts.map((part) => part === second ? { ...part, mime: CODEX_VIDEO_REFERENCE_MIME } : part))
  expect(second.mime).toBe(MEDIA_REFERENCE_MIME)
  expect(videoChannels(changed).map((item) => item.cloud)).toEqual([false, true])
  expect(mediaLabel({ mime: CODEX_VIDEO_REFERENCE_MIME })).toContain("Codex 云端")
  expect(attachmentVirtualText(changed, file)).toBe("[Video 4]")
  expect(toggleVideoChannel(changed, choices[1]!)).toBeUndefined()
  expect(toggleVideoChannel(changed, videoChannels(changed)[1]!)).toEqual(parts)
})
