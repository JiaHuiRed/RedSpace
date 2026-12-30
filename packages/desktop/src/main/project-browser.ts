import { BrowserWindow } from "electron"
import {
  localPage,
  pageKey,
  type BrowserCommand,
  type BrowserUpdate,
  type PageAccess,
  type PageAccessUpdate,
  type PageRequest,
} from "@redcode-ai/core/project-browser"
import { ProjectTab } from "./project-tab"

const windows = new Map<number, ProjectBrowserHost>()
const accessListeners = new Set<() => void>()

// Only transitions cross the process boundary. Never ask a guest for its URL, title or DOM.
export function watchProjectAccess(signal: AbortSignal, send: (message: PageAccessUpdate) => void) {
  if (signal.aborted) return
  let previous = new Map<string, PageAccess>()
  const refresh = () => {
    const pages = ProjectBrowserHost.access()
    if (pages.size === previous.size && [...pages].every(([key, value]) => previous.get(key) === value)) return
    send({ type: "project-access", pages: [...pages] })
    previous = pages
  }
  accessListeners.add(refresh)
  signal.addEventListener("abort", () => accessListeners.delete(refresh), { once: true })
  refresh()
}

const serverPorts = new Set<number>()
export function reserveServerPort(port: number) {
  serverPorts.add(port)
  return () => serverPorts.delete(port)
}

function reserved(url: URL) {
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80))
  const renderer = localPage(process.env.ELECTRON_RENDERER_URL ?? "")
  return (
    serverPorts.has(port) ||
    (!!renderer && port === Number(renderer.port || (renderer.protocol === "https:" ? 443 : 80)))
  )
}

export function projectAddress(raw: string) {
  const url = localPage(raw)
  return !!url && !reserved(url)
}

function projectResource(raw: string) {
  if (/^(data|blob):/.test(raw)) return true
  if (!/^https?:/.test(raw) || !URL.canParse(raw)) return false
  // Filter the port even when a host alias or another loopback spelling is used.
  return !reserved(new URL(raw))
}

export function projectHost(win: BrowserWindow) {
  const id = win.webContents.id
  let host = windows.get(id)
  if (!host) {
    host = new ProjectBrowserHost(win)
    windows.set(id, host)
    win.once("closed", () => discardBrowser(id))
  }
  return host
}

export function discardBrowser(id: number) {
  windows.get(id)?.dispose()
  windows.delete(id)
}

export class ProjectBrowserHost {
  private binding = ""
  private key = ""
  private tabs = new Map<string, ProjectTab>()
  private current?: ProjectTab
  private dismissed = new Map<string, string | undefined>()
  private lastRun = new WeakMap<ProjectTab, string>()
  private bounds?: Extract<BrowserCommand, { action: "bounds" }>["bounds"]
  constructor(readonly win: BrowserWindow) {}

  static access() {
    const pages = new Map<string, PageAccess>()
    const active = new Set<string>()
    for (const host of windows.values()) {
      const { key, current } = host
      if (!key) continue
      // The driver rejects duplicate bindings even if only one window has a page.
      if (active.has(key) && (current || pages.has(key))) pages.set(key, "multiple")
      else if (current) pages.set(key, !current.visible ? "hidden" : current.shared ? "shared" : "manual")
      active.add(key)
    }
    return pages
  }

  private publish(extra: Partial<BrowserUpdate> = {}) {
    for (const refresh of accessListeners) refresh()
    if (!this.binding || this.win.isDestroyed() || this.win.webContents.isDestroyed()) return
    this.win.webContents.send("project-browser:state", { binding: this.binding, state: this.current?.state, ...extra })
  }

  private open() {
    if (!this.current) {
      const tab: ProjectTab = new ProjectTab(this.win, projectAddress, projectResource, (event) => {
        if (tab === this.current) this.publish(event)
      })
      this.current = tab
      this.tabs.set(this.key, tab)
      if (this.tabs.size > 3) this.forget(this.tabs.keys().next().value!)
      tab.layout(this.bounds)
    }
    return this.current
  }

  private forget(key: string) {
    const tab = this.tabs.get(key)
    if (!tab) return
    this.tabs.delete(key)
    if (this.current === tab) this.current = undefined
    tab.dispose()
    this.dismissed.set(key, this.lastRun.get(tab))
    if (this.dismissed.size > 48) this.dismissed.delete(this.dismissed.keys().next().value!)
  }

  private suspend() {
    const tab = this.current
    this.current = undefined
    this.key = this.binding = ""
    this.bounds = undefined
    tab?.hide()
    for (const refresh of accessListeners) refresh()
  }

  async command(binding: string, command: BrowserCommand) {
    if (typeof binding !== "string" || !binding || binding.length > 80 || !command) return
    if (command.action === "bind") {
      const scope = command.scope
      if (
        !scope ||
        typeof scope.directory !== "string" ||
        !scope.directory ||
        scope.directory.length > 4096 ||
        typeof scope.sessionID !== "string" ||
        !/^ses_[a-zA-Z0-9_-]{1,128}$/.test(scope.sessionID)
      )
        return
      this.suspend()
      this.binding = binding
      this.key = pageKey(scope)
      this.current = this.tabs.get(this.key)
      if (this.current) {
        this.tabs.delete(this.key)
        this.tabs.set(this.key, this.current)
      }
      this.publish()
      return
    }
    if (!this.key || binding !== this.binding) return
    const tab = this.current
    switch (command.action) {
      case "unbind":
        return this.suspend()
      case "bounds":
        this.bounds = command.bounds
        tab?.layout(this.bounds)
        return
      case "navigate": {
        const url = localPage(command.url, true)
        if (!url || !projectAddress(url.href)) throw Error("Not a local project address")
        const target = this.open()
        target.release()
        this.dismissed.delete(this.key)
        this.publish()
        await target.navigate(url.href)
        return
      }
      case "destroy":
        this.forget(this.key)
        this.publish()
        return
      case "hide":
        this.bounds = undefined
        tab?.hide()
        this.publish()
        return
    }
    if (!tab) return
    switch (command.action) {
      case "share":
        if (command.enabled !== true) tab.release()
        else if (tab.visible) tab.shared = true
        this.publish()
        return
      case "viewport":
        tab.release()
        return tab.size(command.width, command.height)
      case "popout":
        return tab.popout()
      case "capture":
        return tab.capture()
      case "stop":
      case "back":
      case "forward":
      case "reload":
        return tab.history(command.action)
    }
  }

  active(key: string) {
    return !!this.binding && this.key === key
  }
  owns(key: string) {
    return this.tabs.has(key) || this.dismissed.has(key)
  }

  hasPage(key: string) {
    return this.tabs.has(key)
  }
  clearDismissal(key: string) {
    this.dismissed.delete(key)
  }

  target(request: PageRequest, address?: string) {
    if (!this.active(pageKey(request))) return
    const previous = this.current
    // Only a newly opened page may wait for the renderer to mount it.
    if (previous && !previous.visible) return
    if (!previous) {
      if (!address || !projectAddress(address) || this.dismissed.get(this.key) === request.run) return
      this.open().shared = true
    }
    if (this.current) this.lastRun.set(this.current, request.run)
    if (!previous) this.publish({ reveal: true })
    return this.current
  }

  dispose() {
    this.suspend()
    for (const tab of this.tabs.values()) tab.dispose()
    this.tabs.clear()
  }
}

export function projectTarget(request: PageRequest, address?: string, independent = false) {
  const key = pageKey(request)
  const hosts = [...windows.values()]
  const candidates = hosts.filter((host) => host.active(key))
  if (independent && !hosts.some((host) => host.hasPage(key))) {
    for (const host of hosts) host.clearDismissal(key)
    return
  }
  // There is no window identity on a sidecar tool invocation. Never guess between two owners.
  if (candidates.length > 1)
    throw Error("This session is open in multiple workbenches. Close the duplicate before sharing.")
  const target = candidates[0]?.target(request, address)
  if (!target && hosts.some((host) => host.owns(key)))
    throw Error("The project page is hidden or closed. Restore the preview and check its sharing state. Do not replay.")
  return target
}
