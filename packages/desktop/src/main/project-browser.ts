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

function refreshAccess() {
  for (const refresh of accessListeners) refresh()
}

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
  private recent = new Set<string>()
  private collapsed = new WeakSet<ProjectTab>()
  private dismissed = new Map<string, string | undefined>()
  private lastRun = new WeakMap<ProjectTab, string>()
  private bounds?: Extract<BrowserCommand, { action: "bounds" }>["bounds"]
  constructor(readonly win: BrowserWindow) {}

  private get current() {
    return this.tabs.get(this.key)
  }

  private matches(key: string) {
    return this.key === key || this.tabs.has(key)
  }

  static access() {
    const pages = new Map<string, PageAccess>()
    const hosts = [...windows.values()]
    for (const host of hosts) {
      for (const [key, tab] of host.tabs) {
        const duplicate = hosts.some((other) => other !== host && other.matches(key))
        pages.set(key, duplicate ? "multiple" : tab.shared ? "shared" : "manual")
      }
    }
    return pages
  }

  private publish(extra: Partial<BrowserUpdate> = {}) {
    refreshAccess()
    if (!this.binding || this.win.isDestroyed() || this.win.webContents.isDestroyed()) return
    this.win.webContents.send("project-browser:state", { binding: this.binding, state: this.current?.state, ...extra })
  }

  private open(key: string, address?: string) {
    const previous = this.tabs.get(key)
    if (previous) return previous
    const tab: ProjectTab = new ProjectTab(this.win, projectAddress, projectResource, (event) => {
      if (tab === this.current) this.publish(event)
      else if (this.tabs.get(key) === tab) refreshAccess()
    })
    if (address) tab.share(address)
    this.tabs.set(key, tab)
    this.dismissed.delete(key)
    tab.layout(this.key === key ? this.bounds : undefined)
    this.trim()
    return tab
  }

  private trim() {
    // Shared pages belong to WebQA, irrespective of which previews the user recently visited.
    const slots = this.current && !this.current.shared ? 2 : 3
    const idle = [...this.tabs].filter(([key, tab]) => key !== this.key && !tab.shared)
    for (const [key] of idle.slice(0, -slots)) this.forget(key)
  }

  private forget(key: string) {
    const tab = this.tabs.get(key)
    if (!tab) return
    this.tabs.delete(key)
    tab.dispose()
    this.dismissed.set(key, this.lastRun.get(tab))
    if (this.dismissed.size > 48) this.dismissed.delete(this.dismissed.keys().next().value!)
  }

  private suspend() {
    const tab = this.current
    this.key = this.binding = ""
    this.bounds = undefined
    tab?.hide()
    refreshAccess()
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
      this.recent.delete(this.key)
      this.recent.add(this.key)
      if (this.recent.size > 48) this.recent.delete(this.recent.values().next().value!)
      const tab = this.current
      if (tab) {
        this.tabs.delete(this.key)
        this.tabs.set(this.key, tab)
      }
      this.publish({ reveal: !!tab && !this.collapsed.has(tab) })
      return
    }
    if (!this.key || binding !== this.binding) return
    const tab = this.current
    switch (command.action) {
      case "unbind":
        return this.suspend()
      case "bounds":
        this.bounds = command.bounds
        if (tab && this.bounds) this.collapsed.delete(tab)
        tab?.layout(this.bounds)
        return
      case "navigate": {
        const url = localPage(command.url, true)
        if (!url || !projectAddress(url.href)) throw Error("Not a local project address")
        const target = this.open(this.key)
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
        if (tab) this.collapsed.add(tab)
        tab?.hide()
        this.publish()
        return
    }
    if (!tab) return
    switch (command.action) {
      case "share":
        if (command.enabled !== true) tab.release()
        else tab.share()
        this.trim()
        this.publish()
        return
      case "viewport":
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

  static resolve(request: PageRequest, options: { address?: string; independent?: boolean; fresh?: boolean }) {
    const key = pageKey(request)
    const hosts = [...windows.values()]
    const open = hosts.some((host) => host.tabs.has(key))
    if (!open) {
      const continuing = !options.address && !options.independent
      if (hosts.some((host) => host.dismissed.has(key) && (continuing || host.dismissed.get(key) === request.run)))
        throw Error("The project page was closed. Do not replay previous actions.")
      if (options.independent) {
        for (const host of hosts) host.dismissed.delete(key)
        return
      }
    }
    let candidates = hosts.filter((host) => host.matches(key))
    // A first goto can arrive after switching away. Never guess between windows.
    if (!candidates.length && options.address) candidates = hosts.filter((host) => host.recent.has(key))
    if (candidates.length > 1)
      throw Error("This session is open in multiple workbenches. Close the duplicate before sharing.")
    return candidates[0]?.target(request, options.address, options.fresh)
  }

  target(request: PageRequest, address?: string, fresh = false) {
    const key = pageKey(request)
    const previous = this.tabs.get(key)
    if (!previous && (!address || !projectAddress(address) || !this.recent.has(key))) return
    // newpage gets a clean storage partition. Never replace a page under manual or concurrent control.
    if (previous && fresh) {
      previous.assertControl()
      address ??= previous.sharedOrigin
      this.tabs.delete(key)
      previous.dispose()
    }
    const tab = this.open(key, address)
    this.lastRun.set(tab, request.run)
    if (tab !== previous) {
      if (previous && this.collapsed.has(previous)) this.collapsed.add(tab)
      if (this.key === key) this.publish({ reveal: !this.collapsed.has(tab) })
      else refreshAccess()
    }
    return tab
  }

  dispose() {
    this.suspend()
    for (const tab of this.tabs.values()) tab.dispose()
    this.tabs.clear()
    this.recent.clear()
    refreshAccess()
  }
}

export const projectTarget = ProjectBrowserHost.resolve
