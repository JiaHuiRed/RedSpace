import type { ComputerCommand } from "@redcode-ai/core/computer-use"
import type { BrowserCommand } from "@redcode-ai/core/project-browser"
import { projectHost, discardBrowser } from "./project-browser"
import { computerSupported } from "./computer-channel"
import { localComputerPage, validComputerCommand } from "./computer-control"
import { answerComputerPrompt, computerUse } from "./computer-use"
import { execFile } from "node:child_process"
import { access, mkdir, writeFile } from "node:fs/promises"
import { join, resolve, sep } from "node:path"
import { voiceHost } from "./voice"
import voiceWorker from "./voice-worker.py?raw"
import { BrowserWindow, Notification, app, dialog, powerMonitor, ipcMain as electronIpcMain, shell } from "electron"
import type { IpcMainEvent, IpcMainInvokeEvent } from "electron"
import type { DesktopMenuAction } from "@redcode-ai/app/desktop-menu"
import type { WeixinChatBridge, WeixinChatTarget } from "@redcode-ai/app/weixin-chat"
import { isBabyAction } from "@redcode-ai/ui/token-baby"
import type { babyStore } from "@redcode-ai/ui/token-baby-store"
import type { DesktopPetSnapshot } from "@redcode-ai/ui/desktop-pet"

import type {
  DesktopRuntimeSnapshot,
  InitStep,
  FatalRendererError,
  ServerReadyData,
  SqliteMigrationProgress,
  TitlebarTheme,
  WindowConfig,
  WslConfig,
  MobileGatewayStartInfo,
  MobileGatewayStatus,
  LogDirectories,
} from "../preload/types"
import { runDesktopMenuAction } from "./desktop-menu-actions"
import { isTrustedRendererUrl } from "./renderer-url"
import { getStore } from "./store"
import { replaceServerConnectionList, SERVER_STORE, SERVER_STORE_KEY } from "./server-connection-store"
import { closeBrowserPreview, openHtmlPreview } from "./browser-preview"
import type { UpdateCheckResult, UpdateInstallResult } from "./updater"
import type { SidecarState } from "./sidecar-supervisor"
import type { PetHostClient } from "@redcode-ai/ui/pet-host-client"
import {
  musicLibrary,
  getMainWindows,
  getPinchZoomEnabled,
  openExternalURL,
  setPinchZoomEnabled,
  setTitlebar,
  updateTitlebar,
} from "./windows"
import { openPathChecked } from "./path-actions"
import { windowDisplayState } from "./window-display-state"
import { sampleForWorkbench } from "./runtime-snapshot"

const pickerFilters = (ext?: string[], name?: string) => {
  if (!ext || ext.length === 0) return undefined
  return [{ name: name ?? "Files", extensions: ext }]
}

// 261106 Red IPC payload 上限（注入项必须有硬上限）：渲染层进来的东西在入口处限量，
//   超限 throw 让 invoke reject 回渲染层，而不是写盘/落日志前才炸。
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024
const MAX_GUI_DIAGNOSTICS_BYTES = 4 * 1024 * 1024

type Deps = {
  killSidecar: () => Promise<void> | void
  restartSidecar: () => Promise<void> | void
  getSidecarState: () => SidecarState
  getRuntimeSnapshot: (mode: DesktopRuntimeSnapshot["scope"]) => Promise<DesktopRuntimeSnapshot>
  awaitInitialization: (sendStep: (step: InitStep) => void) => Promise<ServerReadyData>
  getWindowConfig: () => Promise<WindowConfig> | WindowConfig
  consumeInitialDeepLinks: () => Promise<string[]> | string[]
  markDeepLinksReady: () => Promise<void> | void
  getDefaultServerUrl: () => Promise<string | null> | string | null
  setDefaultServerUrl: (url: string | null) => Promise<void> | void
  getWslConfig: () => Promise<WslConfig>
  setWslConfig: (config: WslConfig) => Promise<void> | void
  checkAppExists: (appName: string) => Promise<boolean> | boolean
  listFonts: () => Promise<string[]>
  wslPath: (path: string, mode: "windows" | "linux" | null) => Promise<string>
  wslPaths: (paths: string[], mode: "windows" | "linux" | null) => Promise<string[]>
  resolveAppPath: (appName: string) => Promise<string | null>
  runUpdater: (alertOnFail: boolean) => Promise<void> | void
  checkUpdate: () => Promise<UpdateCheckResult>
  installUpdate: () => Promise<UpdateInstallResult> | UpdateInstallResult
  setBackgroundColor: (color: string) => void
  exportDebugLogs: () => Promise<string>
  getLogDirectories: () => LogDirectories
  openLogDirectory: (kind: "desktop" | "server") => Promise<void>
  saveGuiDiagnostics: (payload: string) => string | undefined
  recordFatalRendererError: (error: FatalRendererError) => Promise<void> | void
  weixinChat: WeixinChatBridge
  getMobileGatewayStatus: () => MobileGatewayStatus
  startMobileGateway: (host: string, directory: string, sessionID: string) => Promise<MobileGatewayStartInfo>
  refreshMobileGatewayPairingCode: () => Promise<MobileGatewayStartInfo>
  stopMobileGateway: () => Promise<void>
  revokeMobileGatewayDevice: (id: string) => boolean
  delegateMobileGatewayApproval: (id: string, session: string) => boolean
  stopMobileGatewayApproval: () => void
  petHost: PetHostClient
  baby?: ReturnType<typeof babyStore>
}

function assertTrustedIpcSender(event: Pick<IpcMainEvent | IpcMainInvokeEvent, "senderFrame">) {
  if (isTrustedRendererUrl(event.senderFrame?.url)) return
  throw new Error("Rejected IPC from an untrusted renderer")
}

export function registerIpcHandlers(deps: Deps) {
  const ipcMain = {
    handle<Args extends unknown[], Result>(
      channel: string,
      listener: (event: IpcMainInvokeEvent, ...args: Args) => Result,
    ) {
      electronIpcMain.handle(channel, (event, ...args: Args) => {
        assertTrustedIpcSender(event)
        return listener(event, ...args)
      })
    },
    on<Args extends unknown[]>(channel: string, listener: (event: IpcMainEvent, ...args: Args) => void) {
      electronIpcMain.on(channel, (event, ...args: Args) => {
        assertTrustedIpcSender(event)
        listener(event, ...args)
      })
    },
  }

  // 261119 Red 桌宠窗已移交 pet-only 宿主进程：GUI 主进程只作为来源客户端推快照/激活。
  // 赤渲染页的回程通道（ready/close/hit/drag）在宿主进程注册（pet-host.ts）。
  ipcMain.handle("desktop-pet:update", (event, snapshot: DesktopPetSnapshot | null) => {
    const source = BrowserWindow.fromWebContents(event.sender)
    if (!source || !getMainWindows().includes(source) || event.senderFrame !== event.sender.mainFrame) return false
    return deps.petHost.push(snapshot)
  })
  ipcMain.on("desktop-pet:activate", (event) => {
    const source = BrowserWindow.fromWebContents(event.sender)
    if (!source || !getMainWindows().includes(source) || event.senderFrame !== event.sender.mainFrame) return
    deps.petHost.activate()
  })

  // Only the main workbench document that initialized the built-in server may control it.
  const initialized = new WeakMap<Electron.WebContents, { ready: boolean }>()
  const isLocalWorkbench = (event: IpcMainEvent | IpcMainInvokeEvent) => {
    if (event.sender.isDestroyed() || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) return false
    const source = BrowserWindow.fromWebContents(event.sender)
    return !!source && getMainWindows().includes(source) && localComputerPage(event.senderFrame.url)
  }
  ipcMain.handle("project-browser:command", (event, binding: string, command: BrowserCommand) => {
    if (!isLocalWorkbench(event) || !initialized.get(event.sender)?.ready) throw Error("Local workbench required")
    return projectHost(BrowserWindow.fromWebContents(event.sender)!).command(binding, command)
  })
  const voice = voiceHost(voiceWorker, process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "RedSpace", "voice") : "")
  if (process.platform === "win32") {
    void app.whenReady().then(() => {
      const suspendVoice = () => {
        voice.cancel()
        for (const win of getMainWindows()) {
          if (win.isDestroyed() || win.webContents.isDestroyed()) continue
          if (initialized.get(win.webContents)?.ready) win.webContents.send("voice:suspend")
        }
      }
      powerMonitor.on("lock-screen", suspendVoice)
      powerMonitor.on("suspend", suspendVoice)
    })
    app.on("before-quit", () => voice.cancel())
  }
  ipcMain.handle("voice:record", async (event, id: string, sessionID: string, audioToken?: unknown) => {
    if (
      process.platform !== "win32" || !isLocalWorkbench(event) || !initialized.get(event.sender)?.ready ||
      typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id) ||
      (audioToken !== undefined && (typeof audioToken !== "string" || !/^[a-f0-9-]{36}$/.test(audioToken))) ||
      typeof sessionID !== "string" || (sessionID !== "daily-draft" && !/^ses_[a-zA-Z0-9_-]{1,128}$/.test(sessionID))
    ) return { error: "cancelled" }
    const page = event.sender
    const route = new URL(page.getURL()).hash.split("?")[0]
    const matches = sessionID === "daily-draft"
      ? !route || /^#(?:home|chat|code)(?:\/|$)/.test(route)
      : route.match(/^#(?:code|chat)\/[^/]+\/([^/]+)$/)?.[1] === sessionID
    if (!matches) return { error: "cancelled" }
    const owner = page.id
    const current = () => !page.isDestroyed() && new URL(page.getURL()).hash.split("?")[0] === route
    const changed = () => {
      if (!current()) voice.cancel(owner, id)
    }
    page.on("did-navigate-in-page", changed)
    try {
      return await voice.record(
        owner,
        id,
        (phase) => {
          if (current()) page.send("voice:phase", id, phase)
        },
        audioToken ? (wav) => {
          if (current() && isLocalWorkbench(event) && initialized.get(page)?.ready)
            page.send("voice:audio", audioToken, wav)
        } : undefined,
      )
    } finally {
      page.off("did-navigate-in-page", changed)
    }
  })
  ipcMain.on("voice:finish", (event, id: string) => {
    if (isLocalWorkbench(event)) voice.finish(event.sender.id, id)
  })
  ipcMain.on("voice:cancel", (event, id: string) => {
    if (isLocalWorkbench(event) && typeof id === "string") voice.cancel(event.sender.id, id)
  })
  ipcMain.handle("desktop-pet:baby", (event, action?: unknown) => {
    if (!isLocalWorkbench(event) || !deps.baby) throw new Error("仅支持本机桌面工作区")
    if (action === undefined) return deps.baby.read()
    if (!isBabyAction(action)) throw new Error("未知的赤豆操作")
    return deps.baby.change(action)
  })
  const isWorkbench = (event: IpcMainEvent | IpcMainInvokeEvent) => computerSupported && isLocalWorkbench(event)
  ipcMain.handle("get-runtime-snapshot", (event, mode: unknown) =>
    sampleForWorkbench(
      mode,
      () => (isLocalWorkbench(event) ? initialized.get(event.sender) : undefined),
      deps.getRuntimeSnapshot,
    ),
  )
  ipcMain.handle("computer:command", async (event, command: ComputerCommand) => {
    if (!isWorkbench(event) || !initialized.has(event.sender)) {
      return { state: { phase: "off" }, error: "电脑操作仅支持本地 Code 会话" }
    }
    if (!validComputerCommand(command, event.sender.getURL())) {
      return { state: computerUse.state(event.sender), error: "请在授权的 Code 会话中操作" }
    }
    const reply = await computerUse.command(event.sender, command)
    // The active tab can change while a window frame is being sampled.
    if (
      (reply.preview || reply.guide) &&
      (event.sender.isDestroyed() || !isWorkbench(event) || !validComputerCommand(command, event.sender.getURL()))
    )
      return { state: { phase: "off" } }
    return reply
  })
  ipcMain.on("computer:subscribe", (event) => {
    if (isWorkbench(event)) event.sender.send("computer:state", computerUse.state(event.sender))
  })
  ipcMain.on("computer:heartbeat", (event) => {
    if (isWorkbench(event) && initialized.has(event.sender)) computerUse.heartbeat(event.sender)
  })
  ipcMain.on("computer:prompt-answer", (event, id: unknown, answer: unknown) => {
    if (!isWorkbench(event) || !initialized.has(event.sender)) return
    if (typeof id !== "number" || !Number.isSafeInteger(id)) return
    if (answer !== undefined && (typeof answer !== "number" || !Number.isSafeInteger(answer) || answer < 0)) return
    answerComputerPrompt(event.sender, id, answer)
  })
  ipcMain.handle("kill-sidecar", () => deps.killSidecar())
  // 261021 Red 审计 RC21-06：自动恢复进入 failed 之后，界面上的显式重试走这条；
  //   supervisor 保证不会因此产生第二个并行的恢复任务。
  ipcMain.handle("restart-sidecar", () => deps.restartSidecar())
  // 261205 Red GUI V2 审计 F13：renderer 晚挂载/刷新时没有历史事件可听，先读 supervisor
  // 现有事实；之后的恢复由 sidecar-state 广播续接。V1 不调用这条，行为不变。
  ipcMain.handle("get-sidecar-state", () => deps.getSidecarState())
  ipcMain.handle("await-initialization", async (event: IpcMainInvokeEvent) => {
    const send = (step: InitStep) => event.sender.send("init-step", step)
    const client = event.sender
    const local = isLocalWorkbench(event)
    if (local && !initialized.has(client)) {
      initialized.set(client, { ready: false })
      const owner = client.id
      const reset = () => {
        discardBrowser(owner)
        voice.cancel(owner)
        initialized.delete(client)
        client.off("did-start-navigation", navigate)
        client.off("render-process-gone", reset)
        client.off("destroyed", reset)
        computerUse.end(client)
      }
      const navigate = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
        if (details.isMainFrame && !details.isSameDocument) reset()
      }
      client.on("did-start-navigation", navigate)
      client.once("render-process-gone", reset)
      client.once("destroyed", reset)
    }
    const document = local ? initialized.get(client) : undefined
    const ready = await deps.awaitInitialization(send)
    if (document) document.ready = true
    return ready
  })
  ipcMain.handle("get-window-config", () => deps.getWindowConfig())
  ipcMain.handle("consume-initial-deep-links", () => deps.consumeInitialDeepLinks())
  ipcMain.handle("mark-deep-links-ready", () => deps.markDeepLinksReady())
  ipcMain.handle("get-default-server-url", () => deps.getDefaultServerUrl())
  ipcMain.handle("set-default-server-url", (_event: IpcMainInvokeEvent, url: string | null) =>
    deps.setDefaultServerUrl(url),
  )
  ipcMain.handle("get-wsl-config", () => deps.getWslConfig())
  ipcMain.handle("set-wsl-config", (_event: IpcMainInvokeEvent, config: WslConfig) => deps.setWslConfig(config))
  ipcMain.handle("check-app-exists", (_event: IpcMainInvokeEvent, appName: string) => deps.checkAppExists(appName))
  ipcMain.handle("list-fonts", () => deps.listFonts())
  ipcMain.handle("wsl-path", (_event: IpcMainInvokeEvent, path: string, mode: "windows" | "linux" | null) =>
    deps.wslPath(path, mode),
  )
  ipcMain.handle("wsl-paths", (_event: IpcMainInvokeEvent, paths: string[], mode: "windows" | "linux" | null) =>
    deps.wslPaths(paths, mode),
  )
  ipcMain.handle("resolve-app-path", (_event: IpcMainInvokeEvent, appName: string) => deps.resolveAppPath(appName))
  ipcMain.handle("run-updater", (_event: IpcMainInvokeEvent, alertOnFail: boolean) => deps.runUpdater(alertOnFail))
  ipcMain.handle("check-update", () => deps.checkUpdate())
  ipcMain.handle("install-update", () => deps.installUpdate())
  ipcMain.handle("set-background-color", (_event: IpcMainInvokeEvent, color: string) => deps.setBackgroundColor(color))
  ipcMain.handle("export-debug-logs", () => deps.exportDebugLogs())
  ipcMain.handle("get-log-directories", () => deps.getLogDirectories())
  ipcMain.handle("open-log-directory", (_event: IpcMainInvokeEvent, kind: "desktop" | "server") => {
    if (kind !== "desktop" && kind !== "server") throw new Error("Unknown log directory")
    return deps.openLogDirectory(kind)
  })
  ipcMain.handle("save-gui-diagnostics", (_event: IpcMainInvokeEvent, payload: string) => {
    // 261106 Red 4MB 顶：诊断串写日志文件，无上限会让渲染层异常把日志卷撑爆
    const size = Buffer.byteLength(payload, "utf8")
    if (size > MAX_GUI_DIAGNOSTICS_BYTES)
      throw new Error(`GUI diagnostics payload too large: ${size} bytes exceeds the ${MAX_GUI_DIAGNOSTICS_BYTES} limit`)
    return deps.saveGuiDiagnostics(payload) ?? null
  })
  ipcMain.handle("record-fatal-renderer-error", (_event: IpcMainInvokeEvent, error: FatalRendererError) =>
    deps.recordFatalRendererError(error),
  )
  const chatWindow = (event: IpcMainInvokeEvent) => {
    const source = BrowserWindow.fromWebContents(event.sender)
    if (!source || !getMainWindows().includes(source) || event.senderFrame !== event.sender.mainFrame)
      throw new Error("WeChat pairing is only available in the desktop chat window")
    return deps.weixinChat
  }
  ipcMain.handle("weixin-chat:status", (event) => chatWindow(event).status())
  ipcMain.handle("weixin-chat:start", (event, target: WeixinChatTarget) =>
    chatWindow(event).start({
      directory: target.directory,
      sessionID: target.sessionID,
      companionID: target.companionID,
    }),
  )
  ipcMain.handle("weixin-chat:pin", (event, id: string, code: string) => chatWindow(event).pin(id, code))
  ipcMain.handle("weixin-chat:stop", (event, id: string) => chatWindow(event).stop(id))
  function assertLanWindow(event: IpcMainInvokeEvent) {
    if (!isLocalWorkbench(event)) throw new Error("LAN relay is only available in the local desktop workbench")
  }
  ipcMain.handle("get-mobile-gateway-status", (event) => {
    assertLanWindow(event)
    return deps.getMobileGatewayStatus()
  })
  ipcMain.handle("start-mobile-gateway", (event, host: string, directory: string, sessionID: string) => {
    assertLanWindow(event)
    if (typeof host !== "string" || typeof directory !== "string" || typeof sessionID !== "string" ||
        host === "127.0.0.1" || directory.length > 4096)
      throw new Error("Choose a private IPv4 interface and an existing session")
    return deps.startMobileGateway(host, directory, sessionID)
  })
  ipcMain.handle("refresh-mobile-gateway-pairing-code", (event) => {
    assertLanWindow(event)
    return deps.refreshMobileGatewayPairingCode()
  })
  ipcMain.handle("stop-mobile-gateway", (event) => {
    assertLanWindow(event)
    return deps.stopMobileGateway()
  })
  ipcMain.handle("revoke-mobile-gateway-device", (event, id: string) => {
    assertLanWindow(event)
    if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) return false
    return deps.revokeMobileGatewayDevice(id)
  })
  ipcMain.handle("delegate-mobile-gateway-approval", (event, id: string, session: string) => {
    assertLanWindow(event)
    const current = new URL(event.sender.getURL()).hash.match(/^#code\/[^/]+\/([^/?#]+)(?:\?.*)?$/)?.[1]
    if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id) ||
        typeof session !== "string" || !/^ses_[A-Za-z0-9_-]{1,128}$/.test(session) || current !== session) return false
    return deps.delegateMobileGatewayApproval(id, session)
  })
  ipcMain.handle("stop-mobile-gateway-approval", (event) => {
    assertLanWindow(event)
    return deps.stopMobileGatewayApproval()
  })
  ipcMain.handle("store-get", (_event: IpcMainInvokeEvent, name: string, key: string) => {
    try {
      const store = getStore(name)
      const value = store.get(key)
      if (value === undefined || value === null) return null
      return typeof value === "string" ? value : JSON.stringify(value)
    } catch {
      return null
    }
  })
  ipcMain.handle("store-set", (_event: IpcMainInvokeEvent, name: string, key: string, value: string) => {
    getStore(name).set(key, value)
  })
  ipcMain.handle("store-set-server-connections", (_event, encodedList: string) => {
    const store = getStore(SERVER_STORE)
    const next = replaceServerConnectionList(store.get(SERVER_STORE_KEY), encodedList)
    store.set(SERVER_STORE_KEY, next)
  })
  ipcMain.handle("store-delete", (_event: IpcMainInvokeEvent, name: string, key: string) => {
    getStore(name).delete(key)
  })
  ipcMain.handle("store-clear", (_event: IpcMainInvokeEvent, name: string) => {
    getStore(name).clear()
  })
  ipcMain.handle("store-keys", (_event: IpcMainInvokeEvent, name: string) => {
    const store = getStore(name)
    return Object.keys(store.store)
  })
  ipcMain.handle("store-length", (_event: IpcMainInvokeEvent, name: string) => {
    const store = getStore(name)
    return Object.keys(store.store).length
  })

  ipcMain.handle("music:list", () => musicLibrary.list())
  ipcMain.handle("music:choose", async (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner) return
    const result = await dialog.showOpenDialog(owner, { properties: ["openDirectory"] })
    if (!result.canceled && result.filePaths[0]) return musicLibrary.add(result.filePaths[0])
  })
  ipcMain.handle("music:lyrics", (_event, url: string) => musicLibrary.lyrics(url))
  ipcMain.handle("music:remove", (_event, id: string) => musicLibrary.remove(id))

  ipcMain.handle(
    "open-directory-picker",
    async (event: IpcMainInvokeEvent, opts?: { multiple?: boolean; title?: string; defaultPath?: string }) => {
      // Anchor the native dialog to its requesting window so it cannot open behind it.
      const owner = BrowserWindow.fromWebContents(event.sender)
      if (!owner || owner.isDestroyed()) return null
      const result = await dialog.showOpenDialog(owner, {
        properties: ["openDirectory", ...(opts?.multiple ? ["multiSelections" as const] : []), "createDirectory"],
        title: opts?.title ?? "Choose a folder",
        defaultPath: opts?.defaultPath,
      })
      if (result.canceled) return null
      return opts?.multiple ? result.filePaths : result.filePaths[0]
    },
  )

  ipcMain.handle(
    "open-file-picker",
    async (
      _event: IpcMainInvokeEvent,
      opts?: {
        multiple?: boolean
        title?: string
        defaultPath?: string
        accept?: string[]
        extensions?: string[]
        filterName?: string
      },
    ) => {
      const result = await dialog.showOpenDialog({
        properties: ["openFile", ...(opts?.multiple ? ["multiSelections" as const] : [])],
        title: opts?.title ?? "Choose a file",
        defaultPath: opts?.defaultPath,
        filters: pickerFilters(opts?.extensions, opts?.filterName),
      })
      if (result.canceled) return null
      return opts?.multiple ? result.filePaths : result.filePaths[0]
    },
  )

  ipcMain.handle(
    "save-file-picker",
    async (_event: IpcMainInvokeEvent, opts?: { title?: string; defaultPath?: string }) => {
      const result = await dialog.showSaveDialog({
        title: opts?.title ?? "Save file",
        defaultPath: opts?.defaultPath,
      })
      if (result.canceled) return null
      return result.filePath ?? null
    },
  )

  ipcMain.on("open-link", (_event: IpcMainEvent, url: string) => {
    openExternalURL(url)
  })

  // 261116 Red A05 桌面浏览器预览：只收字符串文档，经回环 HTTP（随机 token）交给默认浏览器。
  //   不放宽 open-link 白名单，也不走 openPath/下载来冒充「用浏览器打开」。
  ipcMain.handle("open-html-preview", (_event: IpcMainInvokeEvent, document: unknown) => {
    if (typeof document !== "string") throw new Error("open-html-preview expects an HTML document string")
    return openHtmlPreview(document, { openExternal: (url) => shell.openExternal(url) })
  })

  ipcMain.handle("open-path", async (_event: IpcMainInvokeEvent, path: string, app?: string) => {
    if (!app) return openPathChecked(path, (target) => shell.openPath(target))
    await new Promise<void>((resolve, reject) => {
      const [cmd, args] =
        process.platform === "darwin" ? (["open", ["-a", app, path]] as const) : ([app, [path]] as const)
      // 261106 Red 子进程超时不变量：无 timeout 时目标应用拉不起来会让这条 IPC 永久 pending
      execFile(cmd, args, { timeout: 10_000 }, (err) => (err ? reject(err) : resolve()))
    })
  })

  ipcMain.handle("reveal-path", async (_event: IpcMainInvokeEvent, path: string) => {
    await access(path)
    shell.showItemInFolder(path)
  })

  // 260907 ZCode read-clipboard-image 已删：Electron 44 移除主进程 clipboard.readImage
  // （W3C 化），粘贴图片改由渲染层 navigator.clipboard.read() 直读（renderer/index.tsx），
  // clipboard-read 权限在 windows.ts 放行。

  // 260629 Red: 保存图片附件到 sessionDir/.attachments/（renderer 无法用 fs/Bun）
  ipcMain.handle(
    "write-attachment",
    async (_event: IpcMainInvokeEvent, sessionDir: string, filename: string, data: Uint8Array) => {
      // 261106 Red 50MB 顶（与剪贴板大图同量级）：无上限的 Uint8Array 可把内存/磁盘打穿
      if (data.byteLength > MAX_ATTACHMENT_BYTES)
        throw new Error(`Attachment too large: ${data.byteLength} bytes exceeds the ${MAX_ATTACHMENT_BYTES} limit`)
      const dir = resolve(sessionDir, ".attachments")
      await mkdir(dir, { recursive: true })
      const filepath = resolve(dir, filename)
      // 260630 Red 防御路径遍历：确保最终路径在 .attachments/ 内
      if (!filepath.startsWith(dir + sep) && filepath !== dir)
        throw new Error(`Invalid attachment filename: ${filename}`)
      await writeFile(filepath, Buffer.from(data))
      return filepath
    },
  )

  ipcMain.on("show-notification", (_event: IpcMainEvent, title: string, body?: string) => {
    new Notification({ title, body }).show()
  })

  // 260801 Red 任务栏闪烁：失焦才闪（与 get-window-focused 同款 fromWebContents 模式）
  ipcMain.on("flash-frame", (event: IpcMainEvent, flash?: boolean) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (win && !win.isFocused()) win.flashFrame(flash !== false)
  })

  ipcMain.handle("get-window-count", () => getMainWindows().length)

  ipcMain.handle("get-window-focused", (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    return win?.isFocused() ?? false
  })

  // 261205 Red GUI V2 审计 F14：首读当前原生显示状态；后续变更由 windows.ts 的
  // window-display-state 事件推送，renderer 用订阅先行的顺序避免首读覆盖较新事件。
  ipcMain.handle("get-window-display-state", (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    return win ? windowDisplayState(win) : { visible: false, minimized: false, maximized: false }
  })

  ipcMain.handle("set-window-focus", (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    win?.focus()
  })

  ipcMain.handle("show-window", (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    win?.show()
  })

  ipcMain.on("relaunch", () => {
    app.relaunch()
    app.exit(0)
  })

  ipcMain.handle("get-zoom-factor", (event: IpcMainInvokeEvent) => event.sender.getZoomFactor())
  ipcMain.handle("set-zoom-factor", (event: IpcMainInvokeEvent, factor: number) => {
    event.sender.setZoomFactor(factor)
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return
    updateTitlebar(win)
  })
  ipcMain.handle("get-pinch-zoom-enabled", () => getPinchZoomEnabled())
  ipcMain.handle("set-pinch-zoom-enabled", (_event: IpcMainInvokeEvent, enabled: boolean) => {
    setPinchZoomEnabled(enabled)
  })
  ipcMain.handle("set-titlebar", (event: IpcMainInvokeEvent, theme: TitlebarTheme) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return
    setTitlebar(win, theme)
  })
  ipcMain.handle("run-desktop-menu-action", (event: IpcMainInvokeEvent, action: DesktopMenuAction) => {
    runDesktopMenuAction(BrowserWindow.fromWebContents(event.sender), action)
  })

  // 261116 Red 预览服务器跟随应用退出关闭：unref 只保证不阻塞退出，监听端口与缓存也要收口。
  app.once("will-quit", () => {
    void closeBrowserPreview()
  })
}

export function sendSqliteMigrationProgress(win: BrowserWindow, progress: SqliteMigrationProgress) {
  win.webContents.send("sqlite-migration-progress", progress)
}

export function sendMenuCommand(win: BrowserWindow, id: string) {
  win.webContents.send("menu-command", id)
}

export function sendDeepLinks(win: BrowserWindow, urls: string[]) {
  win.webContents.send("deep-link", urls)
}

// 260916 Red Electron 的 Network Service 子进程崩溃后，渲染层所有请求会静默挂住
//   （fetch 既不 resolve 也不 reject），要等 90s 心跳超时才判定断线——实测
//   22:47:26 崩溃、22:48:54 才重连，中间那段空白就是用户看到的白屏。
//   崩溃本身只有主进程能感知（child-process-gone），所以在这里主动告诉渲染层立刻重建事件流。
export function sendNetworkServiceRestart(win: BrowserWindow) {
  win.webContents.send("network-service-restart")
}

// 261021 Red 审计 RC21-06：恢复状态（starting / running / recovering / failed）发给所有窗口。
//   failed 带原因，界面据此给终态与重试按钮；只传状态，不传环境或凭据。
export function broadcastSidecarState(state: SidecarState) {
  for (const win of getMainWindows()) win.webContents.send("sidecar-state", state)
}
