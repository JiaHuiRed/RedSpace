// Only the trusted local desktop can issue control commands. Never expose this bridge as an HTTP or model tool.
export type ComputerMode = "observe" | "click"
export type ComputerState = {
  phase: "off" | "setup" | "active" | "paused"
  sessionID?: string
  mode?: ComputerMode
  label?: string
  reason?: string
  shortcut?: string
}
export type ComputerCommand =
  | { type: "apps"; sessionID: string }
  | { type: "windows"; sessionID: string; appID: string }
  | { type: "start"; sessionID: string; windowID: string; mode: ComputerMode }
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
