import { createHash } from "node:crypto"
import { CompanionInvalidInput } from "./schema"

export function digest(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex")
}

export function decode(bytes: Uint8Array, file: string) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    // The source bytes stay intact; replacement decoding would silently rewrite old memories.
    throw new CompanionInvalidInput({ message: `${file} is not valid UTF-8; its original bytes were preserved.` })
  }
}

export function safePath(value: string) {
  const normalized = value.replaceAll("\\", "/").replace(/^\.\//, "")
  if (
    normalized.startsWith("/") ||
    /^[a-z]:/i.test(normalized) ||
    /[\u0000-\u001f]/.test(normalized) ||
    normalized
      .split("/")
      .some(
        (part) =>
          part === ".." ||
          part.includes(":") ||
          /[. ]$/.test(part) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
      )
  )
    throw new CompanionInvalidInput({ message: "Archive contains an unsafe file path." })
  return normalized.replace(/\/$/, "")
}
