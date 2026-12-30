// The preview is an isolated developer page. Never grant the guest a workbench bridge.
export type BrowserScope = { directory: string; sessionID: string }
export type BrowserBounds = { x: number; y: number; width: number; height: number }
export type BrowserCommand =
  | { action: "bind"; scope: BrowserScope }
  | { action: "bounds"; bounds?: BrowserBounds }
  | { action: "navigate"; url: string }
  | { action: "share"; enabled: boolean }
  | { action: "viewport"; width?: number; height?: number }
  | { action: "back" | "forward" | "reload" | "stop" | "hide" | "destroy" | "popout" | "capture" | "unbind" }

export type BrowserState = {
  url: string
  title: string
  loading: boolean
  back: boolean
  forward: boolean
  shared: boolean
  busy: boolean
  detached: boolean
  viewport?: { width: number; height: number }
  error?: string
}
export type PageCapture = { jpeg: string; location: string; revision: number; width: number; height: number }
export type BrowserUpdate = {
  binding: string
  state?: BrowserState
  reveal?: boolean
  note?: string
}
export type ProjectBrowser = {
  send(binding: string, command: BrowserCommand): Promise<PageCapture | undefined>
  listen(receive: (event: BrowserUpdate) => void): () => void
}

// Sidecar-only. The renderer cannot send tool steps or choose the tool's owner.
export type PageAccess = "manual" | "shared" | "hidden" | "multiple"
export type PageAccessUpdate = { type: "project-access"; pages: [key: string, access: PageAccess][] }
export type PageLookup = (scope: BrowserScope) => PageAccess | undefined
export type PageRequest = BrowserScope & {
  run: string
  vision?: boolean
  steps: unknown[]
}
export type PageResult = {
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[]
  isError?: boolean
}
export type PageDriver = (request: PageRequest, signal?: AbortSignal) => Promise<PageResult | undefined>
export type PageCall =
  { type: "project-page"; id: number; request: PageRequest } | { type: "project-cancel"; id: number }
export type PageReply = { type: "project-result"; id: number; result?: PageResult; error?: string }

export function localPage(raw: string, normalize = false) {
  if (typeof raw !== "string" || raw.length > 4096 || /[\x00-\x1f\\]/.test(raw)) return
  try {
    const input = raw.trim()
    const url = new URL(normalize && !input.includes("://") ? "http://" + input : input)
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port === "0") return
    if (normalize && ["0.0.0.0", "[::]"].includes(url.hostname)) url.hostname = "127.0.0.1"
    if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return
    return url
  } catch {
    return
  }
}

export function pageLocation(raw: string) {
  const url = localPage(raw)
  return url ? (url.origin + url.pathname).slice(0, 1024) : ""
}

export function pageKey(scope: BrowserScope) {
  const directory = scope.directory.replaceAll("\\", "/").replace(/\/+$/, "")
  return JSON.stringify([/^[a-z]:\//i.test(directory) ? directory.toLowerCase() : directory, scope.sessionID])
}

// Bounds come in renderer CSS pixels. Clip on all four edges before mounting a native child.
export function fitBrowser(bounds: BrowserBounds, zoom: number, size: { width: number; height: number }) {
  const { x, y, width, height } = bounds
  if (![x, y, width, height, zoom].every(Number.isFinite) || width <= 0 || height <= 0 || zoom <= 0) return
  const left = Math.max(0, Math.ceil(x * zoom))
  const top = Math.max(0, Math.ceil(y * zoom))
  const w = Math.min(size.width, Math.floor((x + width) * zoom)) - left
  const h = Math.min(size.height, Math.floor((y + height) * zoom)) - top
  if (w < 32 || h < 32) return
  return { x: left, y: top, width: w, height: h }
}
