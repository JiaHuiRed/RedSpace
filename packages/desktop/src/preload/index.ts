import type { ComputerPrompt, ComputerState } from "@redcode-ai/core/computer-use"
import { contextBridge, ipcRenderer, webUtils } from "electron"
import { preloadLocale } from "../window-locale"
import type { ElectronAPI, InitStep, SqliteMigrationProgress, WindowDisplayState } from "./types"

// Keep the clicked element in its own frame, not a second copy of a multi-MB
// data URL in the main process. The native download dialog still owns the path.
let contextImage: WeakRef<HTMLImageElement> | undefined
window.addEventListener(
  "contextmenu",
  (event) => {
    if (!event.isTrusted) return
    const target = event.composedPath()[0]
    contextImage = target instanceof HTMLImageElement ? new WeakRef(target) : undefined
  },
  true,
)
ipcRenderer.on("save-context-image", () => {
  const image = contextImage?.deref()
  contextImage = undefined
  if (!image || !/^(data:image\/|blob:)/i.test(image.currentSrc)) return
  const link = document.createElement("a")
  link.href = image.currentSrc
  const name = image.alt.split(/[\\/]/).pop() ?? ""
  link.download = /\.(?:png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i.test(name) ? name : ""
  link.click()
})

// The server selection is fixed at document creation. Changing servers reloads the workbench.
function localWorkbench() {
  if (!process.isMainFrame) return false
  try {
    const server = window.localStorage.getItem("RedCode.gui-v2.server-key")
    return !server || server === "desktop:local" || server === "sidecar"
  } catch {
    return false
  }
}

const local = localWorkbench()
const api: ElectronAPI = {
  initialLocale: preloadLocale(process.argv),
  getRuntimeSnapshot: local ? (mode) => ipcRenderer.invoke("get-runtime-snapshot", mode) : undefined,
  voice: local && process.platform === "win32" ? {
    onSuspend(listener) {
      const suspend = () => listener()
      ipcRenderer.on("voice:suspend", suspend)
      return () => { ipcRenderer.removeListener("voice:suspend", suspend) }
    },
    async record(id, sessionID, onPhase) {
      const update = (_event: unknown, token: string, phase: unknown) => {
        if (token === id && (phase === "recording" || phase === "processing")) onPhase(phase)
      }
      ipcRenderer.on("voice:phase", update)
      try {
        return await ipcRenderer.invoke("voice:record", id, sessionID)
      } finally {
        ipcRenderer.removeListener("voice:phase", update)
      }
    },
    finish: (id) => ipcRenderer.send("voice:finish", id),
    cancel: (id) => ipcRenderer.send("voice:cancel", id),
  } : undefined,
  computerUse: local && process.argv.includes("--redspace-computer-use") ? {
    command: (command) => ipcRenderer.invoke("computer:command", command),
    subscribe: (listener) => {
      let pulse: ReturnType<typeof setInterval> | undefined
      const update = (_event: unknown, state: ComputerState) => {
        if (state.phase === "off") {
          clearInterval(pulse)
          pulse = undefined
        } else {
          pulse ??= setInterval(() => ipcRenderer.send("computer:heartbeat"), 3000)
        }
        listener(state)
      }
      ipcRenderer.on("computer:state", update)
      ipcRenderer.send("computer:subscribe")
      return () => {
        clearInterval(pulse)
        ipcRenderer.removeListener("computer:state", update)
      }
    },
    subscribePrompt: (listener) => {
      let active: number | undefined
      const show = (_event: unknown, prompt: ComputerPrompt) => {
        if (!prompt || typeof prompt.id !== "number" || !Array.isArray(prompt.options)) return
        active = prompt.id
        listener(prompt)
      }
      const dismiss = (_event: unknown, id: number) => {
        if (active !== id) return
        active = undefined
        listener(undefined)
      }
      ipcRenderer.on("computer:prompt", show)
      ipcRenderer.on("computer:prompt-dismiss", dismiss)
      return () => {
        ipcRenderer.removeListener("computer:prompt", show)
        ipcRenderer.removeListener("computer:prompt-dismiss", dismiss)
      }
    },
    answerPrompt: (id, answer) => ipcRenderer.send("computer:prompt-answer", id, answer),
  } : undefined,
  appVersion: process.env.npm_package_version ?? "unknown",
  desktopPet: {
    baby: local && process.argv.includes("--redspace-token-baby") ? {
      read: () => ipcRenderer.invoke("desktop-pet:baby"),
      change: (action) => ipcRenderer.invoke("desktop-pet:baby", action),
      onChange: (refresh) => {
        const handler = () => refresh()
        ipcRenderer.on("desktop-pet:baby-changed", handler)
        return () => ipcRenderer.removeListener("desktop-pet:baby-changed", handler)
      },
    } : undefined,
    update: (snapshot) => ipcRenderer.invoke("desktop-pet:update", snapshot),
    activate: () => ipcRenderer.send("desktop-pet:activate"),
    onClosed: (listener) => {
      ipcRenderer.on("desktop-pet:closed", listener)
      return () => ipcRenderer.removeListener("desktop-pet:closed", listener)
    },
  },
  killSidecar: () => ipcRenderer.invoke("kill-sidecar"),
  awaitInitialization: (onStep) => {
    const handler = (_: unknown, step: InitStep) => onStep(step)
    ipcRenderer.on("init-step", handler)
    return ipcRenderer.invoke("await-initialization").finally(() => {
      ipcRenderer.removeListener("init-step", handler)
    })
  },
  getWindowConfig: () => ipcRenderer.invoke("get-window-config"),
  consumeInitialDeepLinks: () => ipcRenderer.invoke("consume-initial-deep-links"),
  markDeepLinksReady: () => ipcRenderer.invoke("mark-deep-links-ready"),
  getDefaultServerUrl: () => ipcRenderer.invoke("get-default-server-url"),
  setDefaultServerUrl: (url) => ipcRenderer.invoke("set-default-server-url", url),
  getWslConfig: () => ipcRenderer.invoke("get-wsl-config"),
  setWslConfig: (config) => ipcRenderer.invoke("set-wsl-config", config),
  checkAppExists: (appName) => ipcRenderer.invoke("check-app-exists", appName),
  listFonts: () => ipcRenderer.invoke("list-fonts"),
  wslPath: (path, mode) => ipcRenderer.invoke("wsl-path", path, mode),
  wslPaths: (paths, mode) => ipcRenderer.invoke("wsl-paths", paths, mode),
  resolveAppPath: (appName) => ipcRenderer.invoke("resolve-app-path", appName),
  storeGet: (name, key) => ipcRenderer.invoke("store-get", name, key),
  storeSet: (name, key, value) => ipcRenderer.invoke("store-set", name, key, value),
  storeSetServerConnections: (list) => ipcRenderer.invoke("store-set-server-connections", list),
  storeDelete: (name, key) => ipcRenderer.invoke("store-delete", name, key),
  storeClear: (name) => ipcRenderer.invoke("store-clear", name),
  storeKeys: (name) => ipcRenderer.invoke("store-keys", name),
  storeLength: (name) => ipcRenderer.invoke("store-length", name),

  getWindowCount: () => ipcRenderer.invoke("get-window-count"),
  onSqliteMigrationProgress: (cb) => {
    const handler = (_: unknown, progress: SqliteMigrationProgress) => cb(progress)
    ipcRenderer.on("sqlite-migration-progress", handler)
    return () => ipcRenderer.removeListener("sqlite-migration-progress", handler)
  },
  onMenuCommand: (cb) => {
    const handler = (_: unknown, id: string) => cb(id)
    ipcRenderer.on("menu-command", handler)
    return () => ipcRenderer.removeListener("menu-command", handler)
  },
  onDeepLink: (cb) => {
    const handler = (_: unknown, urls: string[]) => cb(urls)
    ipcRenderer.on("deep-link", handler)
    return () => ipcRenderer.removeListener("deep-link", handler)
  },
  onNetworkServiceRestart: (cb) => {
    const handler = () => cb()
    ipcRenderer.on("network-service-restart", handler)
    return () => ipcRenderer.removeListener("network-service-restart", handler)
  },
  onSidecarState: (cb) => {
    const handler = (_: unknown, state: Parameters<typeof cb>[0]) => cb(state)
    ipcRenderer.on("sidecar-state", handler)
    return () => ipcRenderer.removeListener("sidecar-state", handler)
  },
  getSidecarState: () => ipcRenderer.invoke("get-sidecar-state"),
  restartSidecar: () => ipcRenderer.invoke("restart-sidecar"),

  musicLibrary: {
    list: () => ipcRenderer.invoke("music:list"),
    choose: () => ipcRenderer.invoke("music:choose"),
    remove: (id) => ipcRenderer.invoke("music:remove", id),
    lyrics: (url) => ipcRenderer.invoke("music:lyrics", url),
  },
  openDirectoryPicker: (opts) => ipcRenderer.invoke("open-directory-picker", opts),
  openFilePicker: (opts) => ipcRenderer.invoke("open-file-picker", opts),
  saveFilePicker: (opts) => ipcRenderer.invoke("save-file-picker", opts),
  openLink: (url) => ipcRenderer.send("open-link", url),
  openPath: (path, app) => ipcRenderer.invoke("open-path", path, app),
  revealPath: (path) => ipcRenderer.invoke("reveal-path", path),
  openHtmlPreview: (document) => ipcRenderer.invoke("open-html-preview", document),
  pathForSelectedFile: (file) => webUtils.getPathForFile(file),
  writeAttachment: (sessionDir, filename, data) => ipcRenderer.invoke("write-attachment", sessionDir, filename, data),
  showNotification: (title, body) => ipcRenderer.send("show-notification", title, body),
  flashFrame: (flash) => ipcRenderer.send("flash-frame", flash),
  getWindowFocused: () => ipcRenderer.invoke("get-window-focused"),
  setWindowFocus: () => ipcRenderer.invoke("set-window-focus"),
  showWindow: () => ipcRenderer.invoke("show-window"),
  getWindowDisplayState: () => ipcRenderer.invoke("get-window-display-state"),
  onWindowDisplayState: (cb) => {
    const handler = (_: unknown, state: WindowDisplayState) => cb(state)
    ipcRenderer.on("window-display-state", handler)
    return () => ipcRenderer.removeListener("window-display-state", handler)
  },
  relaunch: () => ipcRenderer.send("relaunch"),
  getZoomFactor: () => ipcRenderer.invoke("get-zoom-factor"),
  setZoomFactor: (factor) => ipcRenderer.invoke("set-zoom-factor", factor),
  getPinchZoomEnabled: () => ipcRenderer.invoke("get-pinch-zoom-enabled"),
  setPinchZoomEnabled: (enabled) => ipcRenderer.invoke("set-pinch-zoom-enabled", enabled),
  onPinchZoomEnabledChanged: (cb) => {
    const handler = (_: unknown, enabled: boolean) => cb(enabled)
    ipcRenderer.on("pinch-zoom-enabled-changed", handler)
    return () => ipcRenderer.removeListener("pinch-zoom-enabled-changed", handler)
  },
  onZoomFactorChanged: (cb) => {
    const handler = (_: unknown, factor: number) => cb(factor)
    ipcRenderer.on("zoom-factor-changed", handler)
    return () => ipcRenderer.removeListener("zoom-factor-changed", handler)
  },
  setTitlebar: (theme) => ipcRenderer.invoke("set-titlebar", theme),
  runDesktopMenuAction: (action) => ipcRenderer.invoke("run-desktop-menu-action", action),
  runUpdater: (alertOnFail) => ipcRenderer.invoke("run-updater", alertOnFail),
  checkUpdate: () => ipcRenderer.invoke("check-update"),
  installUpdate: () => ipcRenderer.invoke("install-update"),
  setBackgroundColor: (color: string) => ipcRenderer.invoke("set-background-color", color),
  exportDebugLogs: () => ipcRenderer.invoke("export-debug-logs"),
  getLogDirectories: () => ipcRenderer.invoke("get-log-directories"),
  openLogDirectory: (kind) => ipcRenderer.invoke("open-log-directory", kind),
  saveGuiDiagnostics: (payload: string) => ipcRenderer.invoke("save-gui-diagnostics", payload),
  recordFatalRendererError: (error) => ipcRenderer.invoke("record-fatal-renderer-error", error),
  weixinChat: {
    status: () => ipcRenderer.invoke("weixin-chat:status"),
    start: (target) => ipcRenderer.invoke("weixin-chat:start", target),
    pin: (id, code) => ipcRenderer.invoke("weixin-chat:pin", id, code),
    stop: (id) => ipcRenderer.invoke("weixin-chat:stop", id),
  },
  getMobileGatewayStatus: () => ipcRenderer.invoke("get-mobile-gateway-status"),
  startMobileGateway: (host, directory, sessionID) =>
    ipcRenderer.invoke("start-mobile-gateway", host, directory, sessionID),
  refreshMobileGatewayPairingCode: () => ipcRenderer.invoke("refresh-mobile-gateway-pairing-code"),
  stopMobileGateway: () => ipcRenderer.invoke("stop-mobile-gateway"),
  revokeMobileGatewayDevice: (id) => ipcRenderer.invoke("revoke-mobile-gateway-device", id),
  delegateMobileGatewayApproval: (id, session) => ipcRenderer.invoke("delegate-mobile-gateway-approval", id, session),
  stopMobileGatewayApproval: () => ipcRenderer.invoke("stop-mobile-gateway-approval"),
}

contextBridge.exposeInMainWorld("api", api)
