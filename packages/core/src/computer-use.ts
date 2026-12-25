// Only the trusted local desktop can issue control commands. Never expose this bridge as an HTTP or model tool.
// Windows 10 22H2 and Windows 11 both report NT 10.0. The build distinguishes them.
export function supportsComputerUse(platform: string, arch: string, release: string) {
  if (platform !== "win32" || arch !== "x64") return false
  const build = /^10\.0\.(\d{5})(?:\.\d+)?$/.exec(release)?.[1]
  return Number(build) >= 19045
}

export type ComputerMode = "plan" | "redmind" | "auto"
export function computerMode(agent: string): ComputerMode | undefined {
  if (agent === "build") return "redmind"
  if (agent === "plan" || agent === "redmind" || agent === "auto") return agent
}
export function restrictComputerMode(cap: ComputerMode, role: ComputerMode): ComputerMode {
  if (cap === "plan" || role === "plan") return "plan"
  return cap === "redmind" || role === "redmind" ? "redmind" : "auto"
}
export type ComputerState = {
  phase: "off" | "setup" | "active" | "paused"
  sessionID?: string
  cap?: ComputerMode
  mode?: ComputerMode
  requested?: ComputerMode
  label?: string
  reason?: string
  shortcut?: string
}
export type ComputerCommand =
  | { type: "apps"; sessionID: string }
  | { type: "windows"; sessionID: string; appID: string }
  | { type: "start"; sessionID: string; windowID: string; mode: ComputerMode }
  | { type: "mode" | "elevate"; sessionID: string; mode: ComputerMode }
  | { type: "preview" | "pause" | "resume" | "close"; sessionID: string }
  | { type: "guide-clear"; sessionID: string }
  | { type: "guide-find"; sessionID: string; name: string }
  | { type: "guide-show"; sessionID: string; candidate: string }
export type ComputerGuide = {
  candidates?: { id: string; label: string; role: string; x: number; y: number }[]
  partial?: boolean
  marked?: true
}
// Ephemeral, owner-only, bounded PNG. Never include it in ComputerState,
// history, a model tool result or an approval log.
export type ComputerPreview = {
  width: number
  height: number
  data: string
  capture?: "wgc" | "print"
  point?: { x: number; y: number; pending: boolean; guide?: true; sequence: number }
}
export type ComputerReply = {
  state: ComputerState
  choices?: { id: string; label: string; cap?: ComputerMode }[]
  preview?: ComputerPreview
  guide?: ComputerGuide
  error?: string
}
export type ComputerPrompt = { id: number; message: string; options: string[] }
export type ComputerBridge = {
  command: (command: ComputerCommand) => Promise<ComputerReply>
  subscribe: (listener: (state: ComputerState) => void) => () => void
  subscribePrompt?: (listener: (prompt: ComputerPrompt | undefined) => void) => () => void
  answerPrompt?: (id: number, answer?: number) => void
}
export type ComputerAsk = { message: string; options: string[] }
export type ComputerHost = {
  publish: (state: ComputerState) => void
  ask: (request: ComputerAsk, signal: AbortSignal) => Promise<number | undefined>
}
export type ComputerController = {
  command: (command: ComputerCommand) => Promise<ComputerReply>
  heartbeat: () => void
  stop: () => void
}

export type ComputerRegion = { x: number; y: number; width: number; height: number }
export function validComputerRegion(value: unknown): value is ComputerRegion {
  if (!value || typeof value !== "object") return false
  const { x, y, width, height } = value as ComputerRegion
  return (
    [x, y, width, height].every(Number.isInteger) &&
    x >= 0 &&
    y >= 0 &&
    width > 0 &&
    height > 0 &&
    x + width <= 1000 &&
    y + height <= 1000
  )
}

// Attachment IDs identify observations. The element number belongs to that
// observation only. Never store OS handles, native IDs, field values, control
// names, search text, action purpose, image payload or arbitrary platform errors.
export type ComputerRecord = {
  version: 1
  action: "observe" | "click" | "scroll" | "type" | "key"
  steps?: Pick<ComputerRecord, "action" | "approval" | "dispatch" | "outcome" | "reason" | "samples" | "elapsedMs">[]
  mode: ComputerMode
  beforeID?: string
  afterID?: string
  outcome: "observed" | "changed" | "unchanged" | "verified" | "boundary" | "uncertain" | "blocked" | "cancelled"
  approval: "auto" | "approved" | "denied" | "none"
  elapsedMs: number
  point?: { x: number; y: number }
  variant?: "single" | "double" | "right" | "invoke"
  replace?: boolean
  space?: "pixel"
  imageSize?: { width: number; height: number }
  dispatch?: "not_sent" | "unconfirmed" | "observed"
  capture?: "wgc" | "print"
  element?: number
  controls?: number
  role?: string
  key?: string
  textLength?: number
  delta?: number
  region?: ComputerRegion
  reason?:
    | "protected"
    | "focus_pending"
    | "denied"
    | "target_changed"
    | "expired"
    | "interrupted"
    | "no_effect"
    | "unstable"
    | "edge"
    | "unverified"
    | "duplicate"
    | "capture_failed"
    | "unsupported"
    | "budget"
    | "cleanup"
    | "busy"
    | "stale"
  samples: number
  bytes: number
}
