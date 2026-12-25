// A reference to a selected local recording, never an inline provider file.
export const MEDIA_REFERENCE_MIME = "application/x-redspace-media-reference"
// This is a request to use Codex, never permission to upload the file.
export const CODEX_VIDEO_REFERENCE_MIME = "application/x-redspace-codex-video-reference"

export function isMediaReferenceMime(mime: string | undefined) {
  return mime === MEDIA_REFERENCE_MIME || mime === CODEX_VIDEO_REFERENCE_MIME
}

export function isCodexVideoFile(filename: string) {
  return /\.(?:mp4|webm)$/i.test(filename)
}

const video = [".mp4", ".mov", ".m4v", ".mkv", ".webm"]
const audio = [".wav", ".mp3", ".m4a", ".flac", ".ogg", ".opus", ".aac"]
export const MEDIA_REFERENCE_EXTENSIONS: readonly string[] = [...video, ...audio]

export function mediaReferenceKind(filename: string): "audio" | "video" | undefined {
  const suffix = filename.slice(filename.lastIndexOf(".")).toLowerCase()
  if (video.includes(suffix)) return "video"
  if (audio.includes(suffix)) return "audio"
}
