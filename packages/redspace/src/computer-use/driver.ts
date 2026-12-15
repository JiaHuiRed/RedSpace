import type { ComputerHost } from "@redcode-ai/core/computer-use"

export type DesktopApp = { id: string; label: string }
export type DesktopWindow = DesktopApp & { bounds: string }
export type Frame = {
  width: number
  height: number
  mime: string
  data: string
  bounds: string
}
export type Driver = {
  apps(signal: AbortSignal): Promise<DesktopApp[]>
  windows(appID: string, signal: AbortSignal): Promise<DesktopWindow[]>
  observe(windowID: string, signal: AbortSignal): Promise<Frame>
  click(windowID: string, bounds: string, x: number, y: number, signal: AbortSignal): Promise<boolean>
  close(): Promise<void>
}
export type OpenDriver = (ask: ComputerHost["ask"], disconnected: () => void, signal: AbortSignal) => Promise<Driver>
