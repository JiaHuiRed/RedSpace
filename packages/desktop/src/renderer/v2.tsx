// GUI V2 desktop entry. The shell and its providers live in
// `@redcode-ai/app/gui-v2`; this file only supplies desktop wiring:
//   - connect: authenticated SDK client over the existing preload contract
//     (`awaitInitialization` -> sidecar URL/credentials) and platform fetch.
//   - windowControls: Windows chrome only; macOS keeps its native traffic
//     lights (header inset below), Linux keeps its native frame.
//   - host recovery: Network Service restarts, sidecar `failed` end states and
//     the native window display lifecycle are translated into the shell props
//     `networkGeneration` / `sidecarFailure` / `displayActive`.
// Credentials are passed to the SDK Authorization header and never logged.
import {
  checkServerHealth,
  connectionKey,
  createSdkForServer,
  GuiV2Shell,
  resolveServerList,
  WeixinChatContext,
  LocalDocumentReferenceContext,
  type ServerConnectionEntry,
  type SettingsServersProps,
} from "@redcode-ai/app/gui-v2"
import { ErrorBoundary, createSignal, onCleanup, onMount, Show } from "solid-js"
import { render } from "solid-js/web"
import { detectLocale } from "../../../app/src/i18n/locale"
import { displayActive } from "../main/window-display-state"
import { SERVER_STORE, SERVER_STORE_KEY } from "../main/server-connection-store"
import type { SidecarState, WindowDisplayState } from "../preload/types"
import { platformFetch } from "./fetch"
import { subscribeDeepLinks } from "./deep-link-listener"
import { notifyDesktop } from "./notifications"
import { checkUpdateForWindow, installUpdateForWindow } from "./update-bridge"
import { sidecarFailure, trackHostSignal, trackWindowDisplayState, type SidecarFailure } from "./host-bridge"

const root = document.getElementById("root")

function revealWorkbench() {
  const splash = document.getElementById("startup-splash")
  if (!splash || !root) return
  root.inert = false
  splash.remove()
  if (document.activeElement === document.body) {
    root.querySelector<HTMLTextAreaElement>('.workbench-home textarea[data-slot="draft"]')?.focus({ preventScroll: true })
  }
}

// 当前连的是哪台服务器：V1 的连接列表存在 global.dat 的 server 键，这里只读同一份
// 并复用同一套键与归一化；选中的连接只存本机窗口设置，切换时整页重载。
const ACTIVE_SERVER_KEY = "RedCode.gui-v2.server-key"

async function savedConnections(): Promise<ServerConnectionEntry[]> {
  const raw = await window.api.storeGet(SERVER_STORE, SERVER_STORE_KEY).catch(() => null)
  let stored: unknown[] = []
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { list?: unknown[] }
      stored = Array.isArray(parsed?.list) ? parsed.list : Array.isArray(parsed) ? parsed : []
    } catch {
      stored = []
    }
  }
  const list = resolveServerList({ stored: stored as never, props: [] }) as ServerConnectionEntry[]
  const defaultUrl = await window.api.getDefaultServerUrl().catch(() => null)
  return list.map((entry) => ({
    ...entry,
    ...(entry.type === "http" && defaultUrl && entry.http.url === defaultUrl ? { default: true } : {}),
  }))
}

async function writeConnections(list: ServerConnectionEntry[]) {
  const payload = list.map(({ default: _default, ...entry }) => entry)
  await window.api.storeSetServerConnections(JSON.stringify(payload))
}

async function activeConnection(): Promise<ServerConnectionEntry | undefined> {
  const key = localStorage.getItem(ACTIVE_SERVER_KEY)
  if (!key) return undefined
  const list = await savedConnections()
  return list.find((entry) => String(connectionKey(entry)) === key)
}

async function connectActive(
  active: ServerConnectionEntry | undefined,
  onUrl: (url: string) => void,
): Promise<Awaited<ReturnType<typeof createSdkForServer>>> {
  // 没有选中项或仍选本地 sidecar 时，用 preload 给的地址与凭据。
  if (active && active.type === "http") {
    onUrl(active.http.url)
    return createSdkForServer({ server: active.http, fetch: platformFetch })
  }
  const { url, username, password } = await window.api.awaitInitialization(() => undefined)
  onUrl(url)
  return createSdkForServer({
    server: { url, username: username ?? undefined, password: password ?? undefined },
    fetch: platformFetch,
  })
}

async function chooseDirectory() {
  const directory = await window.api.openDirectoryPicker({ multiple: false })
  return typeof directory === "string" ? directory : undefined
}

function WindowControls(props: { maximized: boolean }) {
  if (!navigator.userAgent.includes("Windows")) return
  const maximizeLabel = () => (props.maximized ? "还原" : "最大化")
  return (
    <div class="rc-v2-window-controls">
      <button
        class="rc-tl rc-tc"
        aria-label="关闭"
        data-v2-tooltip="关闭"
        onClick={() => window.api.runDesktopMenuAction("window.close")}
      />
      <button
        class="rc-tl rc-tm"
        aria-label="最小化"
        data-v2-tooltip="最小化"
        onClick={() => window.api.runDesktopMenuAction("window.minimize")}
      />
      <button
        class="rc-tl rc-tx"
        aria-label={maximizeLabel()}
        data-v2-tooltip={maximizeLabel()}
        onClick={() => window.api.runDesktopMenuAction("window.toggleMaximize")}
      />
    </div>
  )
}

// macOS draws its traffic lights inside the window; the shell header is the
// drag surface and starts at x=0, so mark the OS and let v2.html reserve the
// same 84px V1 leaves. Linux and Windows need no inset.
if (navigator.userAgent.includes("Mac")) {
  document.documentElement.dataset.os = "macos"
  // V1 scales its titlebar inset with zoom (84 / zoom); keep the same contract.
  const inset = (factor: number) => {
    document.documentElement.style.setProperty("--rc-v2-mac-inset", `${84 / (factor || 1)}px`)
  }
  void window.api
    .getZoomFactor()
    .then(inset)
    .catch(() => undefined)
  window.api.onZoomFactorChanged(inset)
}

async function checkDesktopUpdate() {
  const config = await window.api.getWindowConfig().catch(() => ({ updaterEnabled: false }))
  const result = await checkUpdateForWindow(config, () => window.api.checkUpdate())
  const status =
    result.status === "failed"
      ? "failed"
      : result.status === "disabled"
        ? "disabled"
        : result.updateAvailable
          ? "available"
          : "current"
  return { status, available: result.updateAvailable, version: result.version } as const
}

async function installDesktopUpdate() {
  const config = await window.api.getWindowConfig().catch(() => ({ updaterEnabled: false }))
  return (await installUpdateForWindow(config, () => window.api.installUpdate())).status === "downloaded"
}

function notify(title: string, description: string, open: () => void) {
  return notifyDesktop({
    title,
    description,
    href: "workspace",
    api: window.api,
    document,
    Notification,
    handleNotificationClick: open,
  })
}

function App() {
  // 261205 Red GUI V2 审计 F13/F14：现有 preload 已经提供 Network Service 重启通知、
  // sidecar 恢复状态与显式重启；这里只做订阅和契约映射，订阅随根组件清理。
  const [serverUrl, setServerUrl] = createSignal<string>()
  const [networkGeneration, setNetworkGeneration] = createSignal(0)
  const [windowState, setWindowState] = createSignal<WindowDisplayState>()
  const [failure, setFailure] = createSignal<SidecarFailure>()
  const [active, setActive] = createSignal<ServerConnectionEntry>()
  const [connections, setConnections] = createSignal<ServerConnectionEntry[]>([])
  const [booted, setBooted] = createSignal(false)

  const activeKey = () => (active() ? String(connectionKey(active()!)) : "desktop:local")
  const servers = (): SettingsServersProps => ({
    connections: connections(),
    activeKey: activeKey(),
    onChange: async (next) => {
      const defaultUrl = (list: ServerConnectionEntry[]) =>
        list.find((entry) => entry.default && entry.type === "http")?.http.url ?? null
      await writeConnections(next)
      const chosen = defaultUrl(next)
      if (chosen !== defaultUrl(connections())) await window.api.setDefaultServerUrl(chosen)
      setConnections(next)
    },
    // 换服务器要换 SDK、事件流与全部缓存：把列表落盘后整页重载，比局部重建稳。
    onActivate: async (connection) => {
      localStorage.setItem(ACTIVE_SERVER_KEY, String(connectionKey(connection)))
      window.location.reload()
    },
    checkHealth: async (connection, signal) => {
      if (connection.type !== "http") return true
      const result = await checkServerHealth(connection.http, platformFetch, { signal, retryCount: 0 })
      return result.healthy
    },
  })

  onMount(() => {
    void (async () => {
      setConnections(await savedConnections().catch(() => []))
      setActive(await activeConnection().catch(() => undefined))
      setBooted(true)
    })()
  })

  onMount(() => {
    const api = window.api
    if (typeof api.getPinchZoomEnabled === "function") void import("./webview-zoom")
    // 无头 e2e 的最小 window.api 只有连接、目录与附件；恢复信号按存在性接线，
    // 缺失时退化为 no-op，不影响 shell 启动。
    const offNetwork =
      typeof api.onNetworkServiceRestart === "function"
        ? api.onNetworkServiceRestart(() => setNetworkGeneration((count) => count + 1))
        : undefined
    let recoveryStarted = false
    const applySidecarState = (state: SidecarState) => {
      if (state.phase === "recovering" || state.phase === "failed") recoveryStarted = true
      setFailure(sidecarFailure(state, () => api.restartSidecar()))
      // sidecar 在同端口同密码上重新 ready 时旧连接全部失效；从恢复流程转回
      // running 也要让 shell 重建读取与事件流（首次启动不算恢复）。
      if (state.phase === "running" && recoveryStarted) {
        recoveryStarted = false
        setNetworkGeneration((count) => count + 1)
      }
    }
    const offSidecar =
      typeof api.onSidecarState === "function"
        ? trackHostSignal(
            {
              on: api.onSidecarState,
              // 旧 preload 没有首读时只订阅事件。
              get: typeof api.getSidecarState === "function" ? api.getSidecarState : undefined,
            },
            applySidecarState,
          )
        : undefined
    const offWindow = trackWindowDisplayState(api, setWindowState)
    onCleanup(() => {
      offNetwork?.()
      offSidecar?.()
      offWindow()
    })
  })

  // 状态未知时交给 shell 的默认行为；读到原生状态后沿用主进程同一份判定。
  const currentDisplayActive = () => {
    const state = windowState()
    return state ? displayActive(state) : undefined
  }

  return (
    // 微信接力只在桌面可用；旧 preload 没有这个桥时值为 undefined，Chat 入口自然不出现。
    <Show when={booted()}>
      <WeixinChatContext.Provider value={window.api.weixinChat}>
        <LocalDocumentReferenceContext.Provider value={() => active()?.type !== "http"}>
        <GuiV2Shell
          standalone={import.meta.env.REDCODE_CHANNEL === "prod"}
          serverKey={activeKey()}
          serverUrl={serverUrl()}
          connect={() => connectActive(active(), setServerUrl)}
          onInitialViewReady={revealWorkbench}
          servers={servers()}
          subscribeDeepLinks={(receive) => subscribeDeepLinks(window.api, receive)}
          notifyReminder={notify}
          notifyTask={notify}
          checkDesktopUpdate={checkDesktopUpdate}
          installDesktopUpdate={installDesktopUpdate}
          subscribeDesktopMenu={(receive) => window.api.onMenuCommand?.(receive) ?? (() => {})}
          chooseDirectory={chooseDirectory}
          openProjectDirectory={active()?.type === "http" ? undefined : window.api.openPath}
          revealPath={active()?.type === "http" ? undefined : window.api.revealPath}
          openPath={active()?.type === "http" ? undefined : window.api.openPath}
          computerUse={["desktop:local", "sidecar"].includes(activeKey()) ? window.api.computerUse : undefined}
          mobileGateway={["desktop:local", "sidecar"].includes(activeKey()) &&
            window.api.getMobileGatewayStatus && window.api.startMobileGateway && window.api.refreshMobileGatewayPairingCode &&
            window.api.stopMobileGateway && window.api.revokeMobileGatewayDevice ? {
              getMobileGatewayStatus: window.api.getMobileGatewayStatus,
              startMobileGateway: window.api.startMobileGateway,
              refreshMobileGatewayPairingCode: window.api.refreshMobileGatewayPairingCode,
              stopMobileGateway: window.api.stopMobileGateway,
              revokeMobileGatewayDevice: window.api.revokeMobileGatewayDevice,
              delegateMobileGatewayApproval: window.api.delegateMobileGatewayApproval,
              stopMobileGatewayApproval: window.api.stopMobileGatewayApproval,
            } : undefined}
          desktopPet={window.api.desktopPet}
          musicLibrary={window.api.musicLibrary}
          pathForSelectedFile={window.api.pathForSelectedFile}
          writeAttachment={(directory, filename, data) => window.api.writeAttachment(directory, filename, data)}
          windowControls={<WindowControls maximized={windowState()?.maximized === true} />}
          networkGeneration={networkGeneration()}
          displayActive={currentDisplayActive()}
          sidecarFailure={failure()}
          appVersion={window.api.appVersion}
        />
        </LocalDocumentReferenceContext.Provider>
      </WeixinChatContext.Provider>
    </Show>
  )
}

function FatalV2Renderer(props: { error: unknown }) {
  const [exported, setExported] = createSignal<"busy" | "failed" | "done">()
  const zh = detectLocale() === "zh"
  onMount(() => {
    revealWorkbench()
    const error = props.error instanceof Error ? props.error : undefined
    void window.api
      .recordFatalRendererError?.({
        error: error ? `${error.name}: ${error.message.slice(0, 1000)}` : "Unknown renderer failure",
        // Do not store routing, auth tokens or external draft prompts in a crash report URL.
        url: location.origin + location.pathname,
        version: window.api.appVersion,
        platform: "desktop",
      })
      .catch(() => undefined)
  })
  async function exportLogs() {
    if (exported() === "busy" || !window.api.exportDebugLogs) return
    setExported("busy")
    try {
      await window.api.exportDebugLogs()
      setExported("done")
    } catch {
      setExported("failed")
    }
  }
  return (
    <main style={{ padding: "2rem" }} role="alert" data-slot="v2-fatal">
      <h1>{zh ? "RedSpace 工作台未能加载" : "The RedSpace workspace could not load"}</h1>
      <button type="button" onClick={() => location.reload()}>
        {zh ? "重新加载" : "Reload"}
      </button>{" "}
      <button type="button" disabled={exported() === "busy"} onClick={() => void exportLogs()}>
        {zh ? "导出本机诊断日志" : "Export local diagnostics"}
      </button>
      <p role="status">{exported() === "failed" ? (zh ? "导出失败" : "Could not export logs") : ""}</p>
    </main>
  )
}

render(
  () => (
    <ErrorBoundary fallback={(error) => <FatalV2Renderer error={error} />}>
      <App />
    </ErrorBoundary>
  ),
  root!,
)
