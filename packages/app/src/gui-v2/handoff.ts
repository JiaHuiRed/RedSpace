import { base64Encode } from "@redcode-ai/core/util/encode"
import type { ProductMode } from "@/utils/product-mode"

// One locator per window, never a second copy of a draft, file or unconfirmed command.
const KEY = "RedCode.gui-v2.handoff.v1"

export type ReaderHandoff = {
  hasDraft: boolean
  hasUnconfirmed: boolean
  saved: boolean
  session?: { directory: string; sessionID: string }
}
export type SeedDraft = (bucket: string, text: string) => "applied" | "occupied" | "not-mounted"
export type RegisterHandoff = (read: () => ReaderHandoff, seedDraft?: SeedDraft) => () => void
export type GuiV2Handoff = {
  serverKey: string
  mode: ProductMode
  ownerID: string
  routeSessionID: string
  openSession?: true
  session?: ReaderHandoff["session"]
}

export function readGuiV2Handoff(): GuiV2Handoff | undefined {
  try {
    const raw = sessionStorage.getItem(KEY)
    if (!raw) return
    const value = JSON.parse(raw)
    if (!value || typeof value.serverKey !== "string" || (value.mode !== "code" && value.mode !== "chat")) return
    if (
      typeof value.ownerID !== "string" ||
      !value.ownerID ||
      typeof value.routeSessionID !== "string" ||
      !value.routeSessionID
    )
      return
    if (value.session && (typeof value.session.directory !== "string" || typeof value.session.sessionID !== "string"))
      return
    return value
  } catch {
    // A damaged or unavailable tab-local note must not block ordinary V1 startup.
    return
  }
}

export function writeGuiV2Handoff(value?: GuiV2Handoff) {
  try {
    if (value) sessionStorage.setItem(KEY, JSON.stringify(value))
    else sessionStorage.removeItem(KEY)
    return true
  } catch {
    return false
  }
}

export function handoffV2Href(value: GuiV2Handoff) {
  return `/v2.html#${[value.mode, value.ownerID, value.routeSessionID].map(encodeURIComponent).join("/")}`
}

export function handoffV1SessionHref(session: NonNullable<GuiV2Handoff["session"]>) {
  return `/${base64Encode(session.directory)}/session/${encodeURIComponent(session.sessionID)}`
}
