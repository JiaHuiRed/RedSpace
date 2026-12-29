import type { ComputerRegion, ComputerMode } from "@redcode-ai/core/computer-use"

export type DesktopApp = { id: string; label: string; cap?: ComputerMode }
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
  capture?: "wgc" | "print"
  fingerprint?: string
  bounds: string
  moreControls?: boolean
  controls?: WindowElement[]
}
export type Probe = Pick<Frame, "width" | "height" | "bounds" | "capture"> & { fingerprint: string }
export type Driver = {
  apps(signal: AbortSignal): Promise<DesktopApp[]>
  windows(appID: string, signal: AbortSignal): Promise<DesktopWindow[]>
  highlight?(windowID: string, signal: AbortSignal): Promise<void>
  unhighlight?(): void
  guide?(
    windowID: string,
    point: (Pick<WindowElement, "x" | "y"> & { bounds: string }) | undefined,
    signal: AbortSignal,
  ): Promise<boolean>
  probe?(windowID: string, signal: AbortSignal): Promise<Probe>
  observe(
    windowID: string,
    signal: AbortSignal,
    region?: ComputerRegion,
    controls?: boolean,
    offset?: number,
  ): Promise<Frame>
  controls?(
    windowID: string,
    signal: AbortSignal,
    offset: number,
  ): Promise<{ bounds: string; elements: WindowElement[]; more: boolean } | undefined>
  preview?(windowID: string, signal: AbortSignal): Promise<Frame>
  checkPolicy?: () => void
  close(): Promise<void>
}
export type OpenDriver = (disconnected: () => void, signal: AbortSignal) => Promise<Driver>
