import { base64Encode } from "@redcode-ai/core/util/encode"
import { decode64 } from "./base64"

export function legacySessionPath(pathname: string) {
  const match = /^\/([^/]+)\/session\/([^/]+)\/?$/.exec(pathname)
  if (!match) return
  const directory = decode64(match[1])
  if (
    !directory ||
    base64Encode(directory) !== match[1] ||
    !/^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(directory) ||
    /[\x00-\x1f\x7f]/.test(directory) ||
    !/^ses_[A-Za-z0-9_-]+$/.test(match[2])
  )
    return { invalid: true } as const
  return { directory, sessionID: match[2] }
}
