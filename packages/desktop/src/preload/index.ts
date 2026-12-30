import type { ComputerPrompt, ComputerState } from "@redcode-ai/core/computer-use"
import { contextBridge, ipcRenderer, webUtils } from "electron"
import { preloadLocale } from "../window-locale"
import type { ElectronAPI } from "./types"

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

// Only payloads cross the bridge. Neither the IPC event nor the emitter is part of the renderer API.
function subscribe<T extends unknown[]>(channel: string, listener: (...payload: T) => void) {
  const handler = (_event: Electron.IpcRendererEvent, ...payload: T) => listener(...payload)
  ipcRenderer.on(channel, handler)
  return () => {
    ipcRenderer.off(channel, handler)
  }
}

const local = localWorkbench()
const voiceRequests = new Map<string, () => void>()
const api: ElectronAPI = {
  initialLocale: preloadLocale(process.argv),
  getRuntimeSnapshot: local ? (mode) => ipcRenderer.invoke("get-runtime-snapshot", mode) : undefined,
  voice: local && process.platform === "win32" ? {
    onSuspend: (listener) => subscribe("voice:suspend", listener),
    async record(id, sessionID, onPhase, onAudio?: (wav: string) => void) {
      if (voiceRequests.has(id)) return { error: "busy" as const }
      // Scope audio to this invocation even if another caller reuses the recording id.
      const audioToken = typeof onAudio === "function" ? crypto.randomUUID() : undefined
      const stopAudio = audioToken ? subscribe("voice:audio", (token: unknown, wav: unknown) => {
        if (token !== audioToken || typeof wav !== "string" || !wav.startsWith("data:audio/wav;base64,")) return
        stopAudio?.()
        onAudio?.(wav)
      }) : undefined
      const stopPhase = subscribe("voice:phase", (token: string, phase: unknown) => {
        if (token === id && (phase === "recording" || phase === "processing")) onPhase(phase)
      })
      const stop = () => {
        if (voiceRequests.get(id) !== stop) return
        voiceRequests.delete(id)
        stopPhase()
        stopAudio?.()
      }
      voiceRequests.set(id, stop)
      try {
        return await ipcRenderer.invoke("voice:record", id, sessionID, audioToken)
      } finally {
        stop()
      }
    },
    finish: (id) => ipcRenderer.send("voice:finish", id),
    cancel: (id) => {
      // A short recording's audio may already be queued behind the processing event.
      voiceRequests.get(id)?.()
      ipcRenderer.send("voice:cancel", id)
    },
  } : undefined,
  projectBrowser: local ? {
    send: (binding, command) => ipcRenderer.invoke("project-browser:command", binding, command),
    listen: (listener) => subscribe("project-browser:state", listener),
  } : undefined,
  computerUse: local && process.argv.includes("--redspace-computer-use") ? {
    command: (command) => ipcRenderer.invoke("computer:command", command),
    subscribe: (listener) => {
      let pulse: ReturnType<typeof setInterval> | undefined
      const stop = subscribe("computer:state", (state: ComputerState) => {
        if (state.phase === "off") {
          clearInterval(pulse)
          pulse = undefined
        } else {
          pulse ??= setInterval(() => ipcRenderer.send("computer:heartbeat"), 3000)
        }
        listener(state)
      })
      ipcRenderer.send("computer:subscribe")
      return () => {
        clearInterval(pulse)
        stop()
      }
    },
    subscribePrompt: (listener) => {
      let active: number | undefined
      const stopShow = subscribe("computer:prompt", (prompt: ComputerPrompt) => {
        if (!prompt || typeof prompt.id !== "number" || !Array.isArray(prompt.options)) return
        active = prompt.id
        listener(prompt)
      })
      const stopDismiss = subscribe("computer:prompt-dismiss", (id: number) => {
        if (active !== id) return
        active = undefined
        listener(undefined)
      })
      return () => {
        stopShow()
        stopDismiss()
      }
    },
    answerPrompt: (id, answer) => ipcRenderer.send("computer:prompt-answer", id, answer),
  } : undefined,
  appVersion: process.env.npm_package_version ?? "unknown",
  desktopPet: {
    baby: local && process.argv.includes("--redspace-token-baby") ? {
      read: () => ipcRenderer.invoke("desktop-pet:baby"),
      change: (action) => ipcRenderer.invoke("desktop-pet:baby", action),
      onChange: (refresh) => subscribe("desktop-pet:baby-changed", refresh),
    } : undefined,
    update: (snapshot) => ipcRenderer.invoke("desktop-pet:update", snapshot),
    activate: () => ipcRenderer.send("desktop-pet:activate"),
    onClosed: (listener) => subscribe("desktop-pet:closed", listener),
  },
  killSidecar: () => ipcRenderer.invoke("kill-sidecar"),
  awaitInitialization: (onStep) => {
    const stop = subscribe("init-step", onStep)
    return ipcRenderer.invoke("await-initialization").finally(stop)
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
  onSqliteMigrationProgress: (cb) => subscribe("sqlite-migration-progress", cb),
  onMenuCommand: (cb) => subscribe("menu-command", cb),
  onDeepLink: (cb) => subscribe("deep-link", cb),
  onNetworkServiceRestart: (cb) => subscribe("network-service-restart", cb),
  onSidecarState: (cb) => subscribe("sidecar-state", cb),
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
  onWindowDisplayState: (cb) => subscribe("window-display-state", cb),
  relaunch: () => ipcRenderer.send("relaunch"),
  getZoomFactor: () => ipcRenderer.invoke("get-zoom-factor"),
  setZoomFactor: (factor) => ipcRenderer.invoke("set-zoom-factor", factor),
  getPinchZoomEnabled: () => ipcRenderer.invoke("get-pinch-zoom-enabled"),
  setPinchZoomEnabled: (enabled) => ipcRenderer.invoke("set-pinch-zoom-enabled", enabled),
  onPinchZoomEnabledChanged: (cb) => subscribe("pinch-zoom-enabled-changed", cb),
  onZoomFactorChanged: (cb) => subscribe("zoom-factor-changed", cb),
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
