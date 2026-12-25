import { stat } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import {
  CODEX_VIDEO_REFERENCE_MIME,
  MEDIA_REFERENCE_MIME,
  isCodexVideoFile,
  isMediaReferenceMime,
  mediaReferenceKind,
} from "@redcode-ai/core/util/media-reference"
import type { DraftPart } from "./draft"

export type Attachment = { filename: string; filepath?: string; mime: string; url: string }

export function mediaLabel(file: { mime: string; filename?: string }) {
  if (file.mime === CODEX_VIDEO_REFERENCE_MIME) return "Video · Codex 云端"
  if (file.mime !== MEDIA_REFERENCE_MIME) return
  const kind = mediaReferenceKind(file.filename ?? "")
  return kind === "video" ? "Video" : kind === "audio" ? "Audio" : "Media"
}

export function videoChannels(parts: DraftPart[]) {
  return parts.flatMap((part, index) => {
    if (part.type !== "file" || !isMediaReferenceMime(part.mime)) return []
    const cloud = part.mime === CODEX_VIDEO_REFERENCE_MIME
    const name = part.filename ?? ""
    if (!cloud && !isCodexVideoFile(name)) return []
    const text = part.source?.text.value
    const label = text?.startsWith("@") ? text : [text, name].filter(Boolean).join(" ")
    return [{ index, part, cloud, label }]
  })
}

export function toggleVideoChannel(parts: DraftPart[], choice: ReturnType<typeof videoChannels>[number]) {
  // A picker may outlive the draft that opened it. Never toggle a replacement at the same index.
  if (parts[choice.index] !== choice.part) return
  const mime = choice.cloud ? MEDIA_REFERENCE_MIME : CODEX_VIDEO_REFERENCE_MIME
  return parts.with(choice.index, { ...choice.part, mime })
}

export function attachmentVirtualText(parts: DraftPart[], file: Attachment) {
  const label = (item: { mime: string; filename?: string }) =>
    item.mime === CODEX_VIDEO_REFERENCE_MIME
      ? "Video"
      : mediaLabel(item) ?? (item.mime === "application/pdf" ? "PDF" : item.mime.startsWith("image/") ? "Image" : undefined)
  const kind = label(file)
  const count = parts.filter((part) => part.type === "file" && label(part) === kind).length
  return `[${kind} ${count + 1}]`
}

export function attachmentPart(file: Attachment, value: string, start = 0) {
  return {
    type: "file" as const,
    mime: file.mime,
    filename: file.filename,
    url: file.url,
    source: {
      type: "file" as const,
      path: file.filepath ?? file.filename,
      text: { start, end: start + value.length, value },
    },
  }
}

function localMedia(filepath: string, local: boolean): Attachment | undefined {
  if (!local || !mediaReferenceKind(filepath)) return
  // A drive-relative or network path must not trigger a local filesystem probe.
  if (process.platform === "win32" ? !/^[a-z]:[\\/]/i.test(filepath) : !path.isAbsolute(filepath)) return
  return { filename: path.basename(filepath), filepath, mime: MEDIA_REFERENCE_MIME, url: pathToFileURL(filepath).href }
}

export function mediaMention(filepath: string, filename: string, local: boolean) {
  const file = localMedia(filepath, local)
  if (file) return { filename, url: file.url, part: attachmentPart({ ...file, filepath: filename }, "") }
}

export async function pastedMedia(filepath: string, local: boolean) {
  const file = localMedia(filepath, local)
  if (file && (await stat(filepath).catch(() => undefined))?.isFile()) return file
}
