// GUI V2 desktop entry. The shell and its providers live in
// `@redcode-ai/app/gui-v2`; this file only supplies desktop wiring:
//   - connect: authenticated SDK client over the existing preload contract
//     (`awaitInitialization` -> sidecar URL/credentials) and platform fetch.
//   - onReturn: same-window navigation back to the trusted V1 entry.
//   - windowControls: Windows chrome only; macOS keeps its native traffic
//     lights (header inset below), Linux keeps its native frame.
//   - host recovery: Network Service restarts, sidecar `failed` end states and
//     the native window display lifecycle are translated into the shell props
//     `networkGeneration` / `sidecarFailure` / `displayActive`.
// Credentials are passed to the SDK Authorization header and never logged.
import { createSdkForServer, GuiV2Shell } from "@redcode-ai/app/gui-v2"
import { createSignal, onCleanup, onMount } from "solid-js"
import { render } from "solid-js/web"
import { displayActive } from "../main/window-display-state"
import type { SidecarState, WindowDisplayState } from "../preload/types"
import { platformFetch } from "./fetch"
import { subscribeDeepLinks } from "./deep-link-listener"
import { notifyDesktop } from "./notifications"
import { sidecarFailure, trackHostSignal, trackWindowDisplayState, type SidecarFailure } from "./host-bridge"

const root = document.getElementById("root")

async function connect(onUrl: (url: string) => void) {
  const { url, username, password } = await window.api.awaitInitialization(() => undefined)
  onUrl(url)
  return createSdkForServer({
    server: { url, username: username ?? undefined, password: password ?? undefined },
    fetch: platformFetch,
  })
}

// Relative target keeps the same origin in both modes:
// packaged oc://renderer/v2.html -> oc://renderer/index.html, dev stays on the
// Vite origin. The main-process navigation policy already trusts both pages.
function returnToV1() {
  window.location.assign("./index.html")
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
        title="关闭"
        onClick={() => window.api.runDesktopMenuAction("window.close")}
      />
      <button
        class="rc-tl rc-tm"
        aria-label="最小化"
        title="最小化"
        onClick={() => window.api.runDesktopMenuAction("window.minimize")}
      />
      <button
        class="rc-tl rc-tx"
        aria-label={maximizeLabel()}
        title={maximizeLabel()}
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

function App() {
  // 261205 Red GUI V2 审计 F13/F14：现有 preload 已经提供 Network Service 重启通知、
  // sidecar 恢复状态与显式重启；这里只做订阅和契约映射，订阅随根组件清理。
  const [serverUrl, setServerUrl] = createSignal<string>()
  const [networkGeneration, setNetworkGeneration] = createSignal(0)
  const [windowState, setWindowState] = createSignal<WindowDisplayState>()
  const [failure, setFailure] = createSignal<SidecarFailure>()

  onMount(() => {
    const api = window.api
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
    <GuiV2Shell
      serverKey="desktop:local"
      serverUrl={serverUrl()}
      connect={() => connect(setServerUrl)}
      subscribeDeepLinks={(receive) => subscribeDeepLinks(window.api, receive)}
      notifyReminder={(title, description, open) =>
        notifyDesktop({
          title,
          description,
          href: "reminders",
          api: window.api,
          document,
          Notification,
          handleNotificationClick: open,
        })
      }
      onReturn={returnToV1}
      chooseDirectory={chooseDirectory}
      musicLibrary={window.api.musicLibrary}
      writeAttachment={(directory, filename, data) => window.api.writeAttachment(directory, filename, data)}
      windowControls={<WindowControls maximized={windowState()?.maximized === true} />}
      networkGeneration={networkGeneration()}
      displayActive={currentDisplayActive()}
      sidecarFailure={failure()}
    />
  )
}

render(() => <App />, root!)
