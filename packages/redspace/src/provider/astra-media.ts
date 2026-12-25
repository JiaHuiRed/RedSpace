import type { ModelMessage } from "ai"
import { isRecord } from "@/util/record"

export const ASTRA_MEDIA_MODEL = "gpt-6.3-astra"

export function supportsMediaClips(model: unknown) {
  return isRecord(model) && model.providerID === "openai" && isRecord(model.api) &&
    model.api.npm === "@ai-sdk/openai" && model.api.id === ASTRA_MEDIA_MODEL &&
    isRecord(model.capabilities) && isRecord(model.capabilities.input) &&
    model.capabilities.input.audio === true && model.capabilities.input.image === true
}

export function hasAstraAudio(model: unknown, messages: ModelMessage[]) {
  return supportsMediaClips(model) && messages.some((message) =>
    message.role === "user" && Array.isArray(message.content) &&
    message.content.some((part) => part.type === "file" && part.mediaType === "audio/wav"),
  )
}

// SDK 4.0.28 can carry inline WAV as input_file but Responses requires input_audio.
// SDK instances are shared across models: match the serialized model, not the first caller.
export function lowerAstraAudio(body: unknown) {
  if (!isRecord(body) || body.model !== ASTRA_MEDIA_MODEL || !Array.isArray(body.input)) return false
  let changed = false
  let remaining = 8 * 1024 * 1024
  for (let i = body.input.length - 1; i >= 0; i--) {
    const item = body.input[i]
    if (!isRecord(item) || item.role !== "user" || !Array.isArray(item.content)) continue
    for (let j = item.content.length - 1; j >= 0; j--) {
      const part = item.content[j]
      if (!isRecord(part) || part.type !== "input_file") continue
      const data = part.file_data
      if (typeof data !== "string" || !data.startsWith("data:audio/wav;base64,")) continue
      changed = true
      if (data.length > remaining || data.length > 4 * 1024 * 1024) {
        item.content[j] = { type: "input_text", text: "[Audio omitted for size. Read a shorter interval if needed.]" }
        continue
      }
      remaining -= data.length
      item.content[j] = { type: "input_audio", audio_url: data }
    }
  }
  return changed
}
