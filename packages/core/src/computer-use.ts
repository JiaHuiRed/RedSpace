// Only the trusted local desktop can issue control commands. Never expose this bridge as an HTTP or model tool.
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
  | { type: "pause" | "resume" | "close"; sessionID: string }
export type ComputerReply = { state: ComputerState; choices?: { id: string; label: string }[]; error?: string }
export type ComputerBridge = {
  command: (command: ComputerCommand) => Promise<ComputerReply>
  subscribe: (listener: (state: ComputerState) => void) => () => void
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
