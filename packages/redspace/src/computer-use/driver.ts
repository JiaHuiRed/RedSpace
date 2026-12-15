import type { ComputerRegion } from "@redcode-ai/core/computer-use"

export type DesktopApp = { id: string; label: string }
export type DesktopWindow = DesktopApp & { bounds: string }
export type Frame = {
  width: number
  height: number
  mime: string
  data: string
  fingerprint?: string
  bounds: string
}
export type Driver = {
  apps(signal: AbortSignal): Promise<DesktopApp[]>
  windows(appID: string, signal: AbortSignal): Promise<DesktopWindow[]>
  observe(windowID: string, signal: AbortSignal, region?: ComputerRegion): Promise<Frame>
  close(): Promise<void>
}
export type OpenDriver = (disconnected: () => void, signal: AbortSignal) => Promise<Driver>
