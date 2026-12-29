// A reference to a selected local recording, never an inline provider file.
export const MEDIA_REFERENCE_MIME = "application/x-redspace-media-reference"
// This is a request to use Codex, never permission to upload the file.
export const CODEX_VIDEO_REFERENCE_MIME = "application/x-redspace-codex-video-reference"

export const ASTRA_MEDIA_MODEL = "gpt-6.3-astra"

// Check the resolved route, not the picker's ID: a Fast alias can use the same audio transport.
export function supportsMediaClips(model: unknown) {
  const record = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === "object" && !Array.isArray(value)
  return record(model) && model.providerID === "openai" && record(model.api) &&
    model.api.npm === "@ai-sdk/openai" && model.api.id === ASTRA_MEDIA_MODEL &&
    record(model.capabilities) && record(model.capabilities.input) &&
    model.capabilities.input.audio === true && model.capabilities.input.image === true
}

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
