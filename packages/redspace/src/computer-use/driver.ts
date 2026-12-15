import type { ComputerRegion } from "@redcode-ai/core/computer-use"

export type DesktopApp = { id: string; label: string }
export type DesktopWindow = DesktopApp & { bounds: string }
/** UI Automation runtime IDs are local evidence only, never model-facing identifiers. */
export type WindowElement = {
  id: string
  parent?: string
  role: string
  name: string
  x: number
  y: number
  enabled: boolean
}
export type Frame = {
  width: number
  height: number
  mime: string
  data: string
  fingerprint?: string
  bounds: string
  controls?: WindowElement[]
}
export type Driver = {
  apps(signal: AbortSignal): Promise<DesktopApp[]>
  windows(appID: string, signal: AbortSignal): Promise<DesktopWindow[]>
  observe(windowID: string, signal: AbortSignal, region?: ComputerRegion, controls?: boolean): Promise<Frame>
  close(): Promise<void>
}
export type OpenDriver = (disconnected: () => void, signal: AbortSignal) => Promise<Driver>
