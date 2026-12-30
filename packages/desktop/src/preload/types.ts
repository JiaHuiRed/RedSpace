import type { ComputerBridge } from "@redcode-ai/core/computer-use"
import type { ProjectBrowser } from "@redcode-ai/core/project-browser"
import type { DesktopRuntimeSnapshot } from "../../../app/src/gui-v2/flight-runtime"
import type { Locale } from "../../../app/src/i18n/locale"
import type { MusicLibrary } from "@redcode-ai/app/music-files"
import type { DesktopMenuAction } from "@redcode-ai/app/desktop-menu"
import type { VoiceBridge } from "@redcode-ai/app/gui-v2"
import type { WeixinChatBridge } from "@redcode-ai/app/weixin-chat"
import type { DesktopPetBridge } from "@redcode-ai/ui/desktop-pet"
import type { SidecarState } from "../main/sidecar-supervisor"
import type { UpdateCheckResult, UpdateInstallResult } from "../main/updater"
import type { WindowDisplayState } from "../main/window-display-state"

export type { DesktopRuntimeSnapshot, SidecarState, WindowDisplayState }

export type MobileGatewayHost = { address: string; name: string }
export type MobileGatewayDevice = { id: string; name: string; pairedAt: number }
export type MobileGatewayStartInfo = {
  url: string
  host: string
  port: number
  pairingCode: string
  pairingExpiresAt: number
  fingerprint: string
  directory?: string
  sessionID?: string
  sourceApproval?: boolean
}
export type MobileGatewayStatus = {
  hosts: MobileGatewayHost[]
  running: boolean
  info: MobileGatewayStartInfo | null
  devices: MobileGatewayDevice[]
  approval?: { deviceID: string; sessionID: string; expiresAt: number }
}

export type LogDirectories = {
  desktop: string
  currentRun: string
  server: string[]
}

export type InitStep = { phase: "server_waiting" } | { phase: "sqlite_waiting" } | { phase: "done" }

export type ServerReadyData = {
  url: string
  username: string | null
  password: string | null
}

export type SqliteMigrationProgress = { type: "InProgress"; value: number } | { type: "Done" }

export type WslConfig = { enabled: boolean }

export type TitlebarTheme = {
  mode: "light" | "dark"
}
export type WindowConfig = {
  updaterEnabled: boolean
}

export type FatalRendererError = {
  error: string
  url: string
  version?: string
  platform: string
  os?: string
}

export type ElectronAPI = {
  readonly initialLocale?: Locale
  voice?: VoiceBridge
  computerUse?: ComputerBridge
  projectBrowser?: ProjectBrowser
  getRuntimeSnapshot?: (mode: DesktopRuntimeSnapshot["scope"]) => Promise<DesktopRuntimeSnapshot>
  appVersion: string
  desktopPet: DesktopPetBridge
  killSidecar: () => Promise<void>
  awaitInitialization: (onStep: (step: InitStep) => void) => Promise<ServerReadyData>
  getWindowConfig: () => Promise<WindowConfig>
  consumeInitialDeepLinks: () => Promise<string[]>
  markDeepLinksReady: () => Promise<void>
  getDefaultServerUrl: () => Promise<string | null>
  setDefaultServerUrl: (url: string | null) => Promise<void>
  getWslConfig: () => Promise<WslConfig>
  setWslConfig: (config: WslConfig) => Promise<void>
  checkAppExists: (appName: string) => Promise<boolean>
  listFonts: () => Promise<string[]>
  wslPath: (path: string, mode: "windows" | "linux" | null) => Promise<string>
  // 261021 Red 审计 RC21-07：多选路径合并成一次 WSL 调用（避免 N 次冷启动）。
  wslPaths: (paths: string[], mode: "windows" | "linux" | null) => Promise<string[]>
  resolveAppPath: (appName: string) => Promise<string | null>
  storeGet: (name: string, key: string) => Promise<string | null>
  storeSet: (name: string, key: string, value: string) => Promise<void>
  storeSetServerConnections: (list: string) => Promise<void>
  storeDelete: (name: string, key: string) => Promise<void>
  storeClear: (name: string) => Promise<void>
  storeKeys: (name: string) => Promise<string[]>
  storeLength: (name: string) => Promise<number>

  getWindowCount: () => Promise<number>
  onSqliteMigrationProgress: (cb: (progress: SqliteMigrationProgress) => void) => () => void
  onMenuCommand: (cb: (id: string) => void) => () => void
  onDeepLink: (cb: (urls: string[]) => void) => () => void
  // 260916 Red Electron Network Service 崩溃通知（见 main/ipc.ts sendNetworkServiceRestart）
  onNetworkServiceRestart: (cb: () => void) => () => void
  // 261021 Red 审计 RC21-06：sidecar 恢复状态；failed 时界面给终态与显式重试。
  onSidecarState: (cb: (state: SidecarState) => void) => () => void
  // 261205 Red GUI V2 审计 F13：晚挂载/刷新时先读当前恢复状态。
  getSidecarState: () => Promise<SidecarState>
  restartSidecar: () => Promise<void>

  musicLibrary: MusicLibrary
  openDirectoryPicker: (opts?: {
    multiple?: boolean
    title?: string
    defaultPath?: string
  }) => Promise<string | string[] | null>
  openFilePicker: (opts?: {
    multiple?: boolean
    title?: string
    defaultPath?: string
    accept?: string[]
    extensions?: string[]
    filterName?: string
  }) => Promise<string | string[] | null>
  saveFilePicker: (opts?: { title?: string; defaultPath?: string }) => Promise<string | null>
  openLink: (url: string) => void
  openPath: (path: string, app?: string) => Promise<void>
  revealPath: (path: string) => Promise<void>
  // 261116 Red A05 桌面浏览器预览：文档经主进程回环 HTTP（随机 token）在默认浏览器打开
  openHtmlPreview: (document: string) => Promise<void>
  pathForSelectedFile: (file: File) => string
  writeAttachment: (sessionDir: string, filename: string, data: Uint8Array) => Promise<string>
  showNotification: (title: string, body?: string) => void
  // 260801 Red 任务栏闪烁：失焦时收到通知/权限请求闪任务栏（仿 TUI attention.bell）
  flashFrame: (flash?: boolean) => void
  getWindowFocused: () => Promise<boolean>
  setWindowFocus: () => Promise<void>
  showWindow: () => Promise<void>
  // 261205 Red GUI V2 审计 F14/F16：原生命中/隐藏/恢复与最大化状态。
  getWindowDisplayState: () => Promise<WindowDisplayState>
  onWindowDisplayState: (cb: (state: WindowDisplayState) => void) => () => void
  relaunch: () => void
  getZoomFactor: () => Promise<number>
  setZoomFactor: (factor: number) => Promise<void>
  getPinchZoomEnabled: () => Promise<boolean>
  setPinchZoomEnabled: (enabled: boolean) => Promise<void>
  onPinchZoomEnabledChanged: (cb: (enabled: boolean) => void) => () => void
  onZoomFactorChanged: (cb: (factor: number) => void) => () => void
  setTitlebar: (theme: TitlebarTheme) => Promise<void>
  runDesktopMenuAction: (action: DesktopMenuAction) => Promise<void>
  runUpdater: (alertOnFail: boolean) => Promise<void>
  checkUpdate: () => Promise<UpdateCheckResult>
  installUpdate: () => Promise<UpdateInstallResult>
  setBackgroundColor: (color: string) => Promise<void>
  exportDebugLogs: () => Promise<string>
  getLogDirectories: () => Promise<LogDirectories>
  openLogDirectory: (kind: "desktop" | "server") => Promise<void>
  saveGuiDiagnostics: (payload: string) => Promise<string | null>
  recordFatalRendererError: (error: FatalRendererError) => Promise<void>
  weixinChat: WeixinChatBridge
  getMobileGatewayStatus: () => Promise<MobileGatewayStatus>
  startMobileGateway: (host: string, directory: string, sessionID: string) => Promise<MobileGatewayStartInfo>
  refreshMobileGatewayPairingCode: () => Promise<MobileGatewayStartInfo>
  stopMobileGateway: () => Promise<void>
  revokeMobileGatewayDevice: (id: string) => Promise<boolean>
  delegateMobileGatewayApproval: (id: string, session: string) => Promise<boolean>
  stopMobileGatewayApproval: () => Promise<void>
}
