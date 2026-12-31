import { randomUUID } from "node:crypto"
import { BrowserWindow, Menu, WebContentsView, session, type WebContents } from "electron"
import {
  fitBrowser,
  pageLocation,
  type BrowserBounds,
  type BrowserState,
  type PageCapture,
} from "@redcode-ai/core/project-browser"
import { describeElement } from "./project-inspect"

type Notice = { reveal?: boolean; note?: string }
const quiet = "#191922"

export function viewportSize(width: number, height: number) {
  if (![width, height].every((n) => Number.isInteger(n) && n >= 120 && n <= 4096)) throw Error("Invalid viewport")
  return { width, height }
}

// A single guest is reparented when popped out. Neither layout nor ownership changes navigate it.
export class ProjectTab {
  readonly view: WebContentsView
  readonly page: WebContents
  private popup?: BrowserWindow
  private bounds?: BrowserBounds
  private viewport?: { width: number; height: number }
  private error?: string
  private requested = ""
  private origin?: string
  private revision = 0
  private closed = false
  private scale = 1
  private owner?: AbortController
  private pending = new Set<number>()
  private settled = 0
  readonly errors: string[] = []
  epoch = 0
  canReload = true

  constructor(
    private win: BrowserWindow,
    private allowed: (url: string) => boolean,
    resource: (url: string) => boolean,
    private notify: (event?: Notice) => void,
  ) {
    const partition = session.fromPartition("project-" + randomUUID(), { cache: false })
    partition.setPermissionRequestHandler((_page, _permission, respond) => respond(false))
    partition.setPermissionCheckHandler(() => false)
    partition.setDevicePermissionHandler(() => false)
    partition.on("will-download", (event) => event.preventDefault())
    // Guard redirects and subresource requests to the workbench itself as well.
    partition.webRequest.onBeforeRequest((details, answer) => {
      const source = details.url.replace(/^ws(s?):/, "http$1:")
      const cancel = details.resourceType === "mainFrame" ? !allowed(source) : !resource(source)
      if (!cancel && details.resourceType === "mainFrame") this.canReload = details.method === "GET"
      if (!cancel && !details.url.startsWith("ws") && /^https?:/.test(details.url)) this.pending.add(details.id)
      answer({ cancel })
    })
    this.view = new WebContentsView({
      webPreferences: {
        session: partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        webviewTag: false,
        navigateOnDragDrop: false,
        disableDialogs: true,
        backgroundThrottling: true,
      },
    })
    this.view.setBackgroundColor(quiet)
    // Electron ignores the first bounds for a hidden child. Size it before attaching, without flashing it.
    this.view.setBounds({ x: 0, y: 0, width: 1280, height: 800 })
    this.view.setVisible(false)
    win.contentView.addChildView(this.view)
    // view.webContents becomes undefined after close. Late callbacks still need isDestroyed().
    this.page = this.view.webContents
    const wc = this.page
    wc.setWindowOpenHandler(() => ({ action: "deny" }))
    wc.on("will-attach-webview", (event) => event.preventDefault())
    wc.on("will-navigate", (e) => {
      if (!allowed(e.url)) e.preventDefault()
    })
    wc.on("will-redirect", (e) => {
      if (e.isMainFrame && !allowed(e.url)) e.preventDefault()
    })
    // A reload or route change keeps the grant. A guest cannot hand it to another local service.
    const checkOrigin = (url: string) => {
      if (this.origin && (!allowed(url) || new URL(url).origin !== this.origin)) this.release()
    }
    wc.on("did-start-navigation", (event) => {
      if (!event.isMainFrame) return
      this.epoch++
      checkOrigin(event.url)
      this.error = undefined
      if (!event.isSameDocument) this.errors.length = 0
      this.notify()
    })
    // The new document is committed before its images and other resources finish loading.
    wc.on("did-navigate", (_, url) => {
      checkOrigin(url)
      this.notify()
    })
    wc.on("did-fail-load", (_, code, _description, _url, main) => {
      if (!main || code === -3) return
      this.error = "load"
      this.notify()
    })
    wc.on("did-stop-loading", () => this.notify())
    wc.on("did-navigate-in-page", () => this.notify())
    wc.on("page-title-updated", () => this.notify())
    wc.on("render-process-gone", () => {
      this.error = "crash"
      this.release()
      this.notify()
    })
    const record = (line: string) => {
      this.errors.push(line)
      if (this.errors.length > 12) this.errors.shift()
    }
    const finish = (details: { id: number }) => {
      if (this.pending.delete(details.id)) this.settled = Date.now()
    }
    partition.webRequest.onErrorOccurred(finish)
    partition.webRequest.onCompleted((details) => {
      finish(details)
      if (details.statusCode >= 400)
        record("HTTP " + details.statusCode + " " + (pageLocation(details.url) || details.resourceType))
    })
    wc.on("console-message", (event) => {
      if (event.level === "error") record("Console error " + pageLocation(event.sourceId) + " L" + event.lineNumber)
    })
    wc.on("context-menu", (event, point) => {
      event.preventDefault()
      if (this.closed || !allowed(wc.getURL())) return
      const opened = this.epoch
      const scale = this.scale
      const inspect = async () => {
        if (this.closed || opened !== this.epoch || !this.visible || scale !== this.scale) return
        const epoch = this.epoch
        const note = await describeElement(wc, point.x / scale, point.y / scale, this.errors)
        if (note && this.epoch === epoch && !this.closed) this.notify({ note })
      }
      Menu.buildFromTemplate([
        { label: "让伙伴看这里", click: () => void inspect().catch(() => {}) },
        { type: "separator" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ]).popup({ window: this.popup ?? this.win })
    })
  }

  get sharedOrigin() {
    return this.origin
  }

  get shared() {
    return !!this.origin
  }

  share(address = this.page.getURL() || this.requested) {
    if (this.allowed(address)) this.origin = new URL(address).origin
  }

  get visible() {
    return !this.closed && this.view.getVisible()
  }
  get networkIdle() {
    return !this.pending.size && Date.now() - this.settled >= 500
  }
  // Electron emulates CSS dimensions inside a scaled native view. CDP input uses view points.
  get inputScale() {
    return this.scale
  }
  get state(): BrowserState {
    const wc = this.page
    return {
      url: pageLocation(wc.getURL()) || pageLocation(this.requested),
      title: wc.getTitle().slice(0, 120),
      loading: wc.isLoadingMainFrame(),
      back: wc.navigationHistory.canGoBack(),
      forward: wc.navigationHistory.canGoForward(),
      busy: !!this.owner,
      shared: this.shared,
      detached: !!this.popup,
      viewport: this.viewport,
      error: this.error,
    }
  }

  private interrupt() {
    this.owner?.abort()
    this.epoch++
  }

  release() {
    this.origin = undefined
    this.interrupt()
  }

  failControl() {
    // A late rejection from a batch we interrupted must not undo the user's choice.
    if (this.owner && !this.owner.signal.aborted) this.interrupt()
  }

  assertControl() {
    if (!this.shared || this.closed)
      throw Error("Project page unavailable or under manual control. Ask the user to share the page.")
    if (this.owner) throw Error("WebQA is already operating this page. Wait for it to finish, then observe again.")
  }

  async control<T>(signal: AbortSignal, run: (signal: AbortSignal) => Promise<T>) {
    this.assertControl()
    const owner = new AbortController()
    this.owner = owner
    this.notify()
    try {
      this.page.setBackgroundThrottling(false)
      return await run(AbortSignal.any([signal, owner.signal]))
    } catch (error) {
      this.failControl()
      throw error
    } finally {
      this.owner = undefined
      if (!this.closed && !this.page.isDestroyed()) {
        this.page.setBackgroundThrottling(true)
        this.notify()
      }
    }
  }

  async navigate(raw: string, fromTool = false) {
    if (this.closed || !this.allowed(raw)) throw Error("Use a local project URL")
    if (fromTool && this.shared) this.share(raw)
    this.requested = raw
    this.error = undefined
    await this.page.loadURL(raw)
  }

  history(action: "back" | "forward" | "reload" | "stop") {
    const wc = this.page
    if (action === "back" && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack()
    if (action === "forward" && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward()
    if (action === "stop") wc.stop()
    if (action === "reload") {
      if (this.error && this.requested) void this.navigate(this.requested).catch(() => {})
      else wc.reload()
    }
    this.notify()
  }

  size(width?: number, height?: number) {
    this.viewport = width === undefined ? undefined : viewportSize(width, height!)
    if (!this.viewport) this.page.disableDeviceEmulation()
    this.reflow()
    this.notify()
  }

  layout(rect?: BrowserBounds) {
    if (rect && !this.bounds) this.win.on("resize", this.reflow)
    if (!rect && this.bounds) this.win.off("resize", this.reflow)
    this.bounds = rect
    this.reflow()
  }

  private reflow = () => {
    if (this.closed || this.win.isDestroyed()) return
    const rect = this.popup
      ? { ...this.popup.getContentBounds(), x: 0, y: 0 }
      : this.bounds && fitBrowser(this.bounds, this.win.webContents.getZoomFactor(), this.win.getContentBounds())
    if (rect) this.view.setBounds(rect)
    this.view.setVisible(!!rect)
    this.page.setAudioMuted(!rect)
    const { width, height } = rect ?? this.view.getBounds()
    this.scale = 1
    if (this.viewport) {
      const v = this.viewport
      this.scale = Math.min(width / v.width, height / v.height, 1)
      this.page.enableDeviceEmulation({
        screenPosition: "desktop",
        viewSize: v,
        screenSize: v,
        viewPosition: { x: 0, y: 0 },
        deviceScaleFactor: 1,
        scale: this.scale,
      })
    }
  }

  popout() {
    if (this.popup) return this.dock()
    this.win.contentView.removeChildView(this.view)
    const popup = new BrowserWindow({
      width: 1100,
      height: 780,
      show: false,
      autoHideMenuBar: true,
      title: "RedSpace · 网页预览",
      backgroundColor: quiet,
      webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true },
    })
    this.popup = popup
    popup.contentView.addChildView(this.view)
    popup.on("resize", this.reflow)
    popup.on("close", (e) => {
      if (this.popup !== popup) return
      e.preventDefault()
      this.dock()
    })
    this.reflow()
    popup.show()
    this.notify()
  }

  dock() {
    const popup = this.popup
    if (!popup) return
    this.popup = undefined
    popup.contentView.removeChildView(this.view)
    popup.destroy()
    if (!this.closed && !this.win.isDestroyed()) {
      this.win.contentView.addChildView(this.view)
      this.reflow()
      this.notify()
    }
  }

  async capture(): Promise<PageCapture | undefined> {
    const epoch = this.epoch
    const location = pageLocation(this.page.getURL())
    if (!location || !this.visible) return
    const clip = this.viewport && {
      x: 0,
      y: 0,
      width: Math.round(this.viewport.width * this.scale),
      height: Math.round(this.viewport.height * this.scale),
    }
    const image = await this.page.capturePage(clip)
    if (this.closed || epoch !== this.epoch || image.isEmpty()) return
    const size = image.getSize()
    const frame = size.width > 1600 ? image.resize({ width: 1600 }) : image
    return { jpeg: frame.toJPEG(82).toString("base64"), location, revision: ++this.revision, ...frame.getSize() }
  }

  hide() {
    this.layout()
    this.dock()
  }

  dispose() {
    if (this.closed) return
    this.closed = true
    this.release()
    this.win.off("resize", this.reflow)
    if (this.popup) this.dock()
    else if (!this.win.isDestroyed()) this.win.contentView.removeChildView(this.view)
    if (!this.page.isDestroyed()) {
      const partition = this.page.session
      partition.webRequest.onBeforeRequest(null)
      partition.webRequest.onCompleted(null)
      partition.webRequest.onErrorOccurred(null)
      this.page.close({ waitForBeforeUnload: false })
      void partition.clearStorageData().catch(() => {})
    }
  }
}
