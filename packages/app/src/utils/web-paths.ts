import { base64Encode } from "@redcode-ai/core/util/encode"
import { decode64 } from "./base64"

export const WEB_V1_BASE = "/v1"

export function isWebV1(pathname: string) {
  return pathname === WEB_V1_BASE || pathname.startsWith(`${WEB_V1_BASE}/`)
}

export function stripWebV1Base(pathname: string) {
  return isWebV1(pathname) ? pathname.slice(WEB_V1_BASE.length) || "/" : pathname
}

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
