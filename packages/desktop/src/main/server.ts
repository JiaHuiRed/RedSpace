import { startupFailure, trackStartup, type StageEvent } from "./sidecar-startup"
import { bindComputerUse } from "./computer-use"
import { reserveServerPort, watchProjectAccess } from "./project-browser"
import { bundledResources } from "@redcode-ai/core/profile"
import type { ChildEvent } from "@redcode-ai/core/sidecar-child"
import { stopSidecarRoot } from "./sidecar-process"
import { recordChild, rememberSidecarTree, type Tree } from "./sidecar-registry"
import { waitForSidecarHealth } from "./server-health"
import type { PageCall } from "@redcode-ai/core/project-browser"
import { projectReceiver } from "./project-channel"
import { driveProject } from "./project-driver"
import { selectModelSystemProxy } from "./model-system-proxy"

import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { app, powerMonitor, session, utilityProcess } from "electron"
import type { Details } from "electron"
import { DEFAULT_SERVER_URL_KEY, WSL_ENABLED_KEY } from "./constants"
import { getUserShell, loadShellEnv } from "./shell-env"
import { getStore } from "./store"
import type { SqliteMigrationProgress } from "../preload/types"

export type WslConfig = { enabled: boolean }

export type HealthCheck = {
  waitUntilHealthy: (options?: { timeoutMs?: number }) => Promise<void>
}

type SidecarMessage =
  | PageCall
  | StageEvent
  | ChildEvent
  | { type: "sqlite"; progress: SqliteMigrationProgress }
  | { type: "model-system-proxy"; id: number; origin: string }
  | { type: "ready" }
  | { type: "stopped" }
  | { type: "error"; error: { message: string; stack?: string } }

export type SidecarListener = { stop: () => Promise<void>; pid: number | undefined }

const SIDECAR_SERVICE_NAME = "redcode server"
const SIDECAR_START_STALL_TIMEOUT = 60_000
const SIDECAR_HEALTH_TIMEOUT_MS = 30_000
const SIDECAR_STOP_TIMEOUT = 6_000

type SpawnLocalServerOptions = {
  signal: AbortSignal
  needsMigration: boolean
  userDataPath: string
  onSqliteProgress?: (progress: SqliteMigrationProgress) => void
  onStdout?: (message: string) => void
  onStderr?: (message: string) => void
  onExit?: (code: number, tree?: Tree) => void
}

export function getDefaultServerUrl(): string | null {
  const value = getStore().get(DEFAULT_SERVER_URL_KEY)
  return typeof value === "string" ? value : null
}

export function setDefaultServerUrl(url: string | null) {
  if (url) {
    getStore().set(DEFAULT_SERVER_URL_KEY, url)
    return
  }

  getStore().delete(DEFAULT_SERVER_URL_KEY)
}

export function getWslConfig(): WslConfig {
  const value = getStore().get(WSL_ENABLED_KEY)
  return { enabled: typeof value === "boolean" ? value : false }
}

export function setWslConfig(config: WslConfig) {
  getStore().set(WSL_ENABLED_KEY, config.enabled)
}

export function preferAppEnv(userDataPath: string) {
  const shell = process.platform === "win32" ? null : getUserShell()
  Object.assign(process.env, {
    ...(shell ? loadShellEnv(shell) : null),
    REDCODE_EXPERIMENTAL_ICON_DISCOVERY: "true",
    // 260807 Red: 移除 FILEWATCHER 注入——@parcel/watcher 原生模块
    // 在 GUI sidecar 常驻触发 V8 Invalid handle abort（0x9E44），
    // 表现为运行约 20 分钟后 sidecar 崩溃、GUI 全面 Failed to fetch。
    // TUI 默认不加载 watcher，从未崩溃；GUI 失去文件监听为可接受副作用。
    REDCODE_CLIENT: "desktop",
    XDG_STATE_HOME: process.env.XDG_STATE_HOME ?? userDataPath,
  })
}

export async function spawnLocalServer(
  hostname: string,
  port: number,
  password: string,
  options: SpawnLocalServerOptions,
) {
  const sidecar = join(dirname(fileURLToPath(import.meta.url)), "sidecar.js")
  const env = await createSidecarEnv()
  options.signal.throwIfAborted()
  const before = Date.now()
  const child = utilityProcess.fork(sidecar, [], {
    cwd: process.cwd(),
    env,
    serviceName: SIDECAR_SERVICE_NAME,
    stdio: "pipe",
  })
  const releasePort = reserveServerPort(port)
  let tree: Tree | undefined
  if (process.platform === "win32") {
    // Electron only guarantees pid from the spawn event until exit.
    child.once("spawn", () => {
      tree = rememberSidecarTree(process.pid, child.pid, before)
    })
  }
  const forceStop = () => stopSidecarRoot(child)
  process.once("exit", forceStop)
  let exited = false
  const lifetime = new AbortController()
  const exit = defer<number>()
  // 261203 Red 桌面端梦境整理只跟随系统挂起/恢复，不读输入空闲、焦点或窗口状态。
  //   fork 后立刻注册：子进程在 worker 就绪前也要记住初始挂起状态，等 startDesktopDreams
  //   启动时一次性带上；退出/启动失败/主动停止时移除监听。
  //   这里记最新状态供 ready 后补投一次，避免 owner 在收到第一个 tick 前没有确定的电源状态。
  let powerSuspended = false
  const stopDreamPower = watchDreamPower((suspended) => {
    powerSuspended = suspended
    if (exited) return
    try {
      child.postMessage({ type: "dream-power", suspended })
    } catch {
      // 子进程可能正好退出；退出事件会移除监听，下一次 spawn 重新注册
    }
  })

  const onProcessGone = (_event: unknown, details: Details) => {
    if (details.type !== "Utility" || details.name !== SIDECAR_SERVICE_NAME) return
    options.onStderr?.(`utility process gone reason=${details.reason} exitCode=${details.exitCode}`)
  }

  app.on("child-process-gone", onProcessGone)
  child.once("exit", (code) => {
    releasePort()
    stopDreamPower()
    exited = true
    lifetime.abort(new Error("Sidecar exited with code " + code))
    app.off("child-process-gone", onProcessGone)
    process.off("exit", forceStop)
    options.onExit?.(code, tree)
    exit.resolve(code)
  })
  child.on("error", (error) => options.onStderr?.(`utility process error: ${serializeError(error).message}`))
  const project = projectReceiver(driveProject, lifetime.signal, (reply) => {
    if (!exited) child.postMessage(reply)
  })
  // Permanent listener for runtime errors (survives cleanup after "ready")
  child.on("message", (message: SidecarMessage) => {
    if (message.type === "project-page" || message.type === "project-cancel") return project(message)
    if (!exited && tree && message.type === "sidecar-child") recordChild(tree, message)
    if (message.type === "error") options.onStderr?.(`sidecar runtime error: ${message.error.message}`)
    if (message.type === "model-system-proxy") {
      const answer = (proxy: string | undefined, failed = false) => {
        if (!exited) child.postMessage({ type: "model-system-proxy-result", id: message.id, proxy, failed })
      }
      void session.defaultSession.resolveProxy(message.origin)
        .then((route) => selectModelSystemProxy(route))
        .then((proxy) => answer(proxy), () => answer(undefined, true))
        .catch(() => {}) // Utility process can exit while Chromium is resolving.
    }
  })

  child.stdout?.on("data", (chunk: Buffer) => options.onStdout?.(chunk.toString("utf8").trimEnd()))
  child.stderr?.on("data", (chunk: Buffer) => options.onStderr?.(chunk.toString("utf8").trimEnd()))

  const startup = trackStartup()
  await new Promise<void>((resolve, reject) => {
    let done = false
    let timeout: NodeJS.Timeout

    const fail = (error: Error) => {
      if (done) return
      done = true
      cleanup()
      reject(error)
    }

    const refreshTimeout = () => {
      clearTimeout(timeout)
      timeout = setTimeout(() => {
        fail(startup.failure("timeout"))
      }, SIDECAR_START_STALL_TIMEOUT)
    }

    const onMessage = (message: SidecarMessage) => {
      if (message.type === "startup-stage") {
        if (startup.enter(message.stage)) refreshTimeout()
        return
      }
      if (message.type === "sqlite") {
        if (!startup.migration(message.progress)) return
        refreshTimeout()
        options.onSqliteProgress?.(message.progress)
        return
      }
      if (message.type === "ready") {
        if (done) return
        done = true
        startup.enter("health")
        cleanup()
        resolve()
        return
      }
      if (message.type === "error") {
        fail(startup.failure(message.error.message))
      }
    }
    const onExit = () => fail(startup.failure("exit"))
    const onError = (error: unknown) => fail(startup.failure(startupFailure(error)))
    // ready 之前还没有 listener 可停。主动取消时沿用启动失败的进程树清理路径。
    const onAbort = () => fail(options.signal.reason)
    const cleanup = () => {
      clearTimeout(timeout)
      options.signal.removeEventListener("abort", onAbort)
      child.off("message", onMessage)
      child.off("exit", onExit)
      child.off("error", onError)
    }

    child.on("message", onMessage)
    child.on("exit", onExit)
    child.on("error", onError)
    options.signal.addEventListener("abort", onAbort, { once: true })
    refreshTimeout()
    child.postMessage({
      type: "start",
      hostname,
      port,
      password,
      userDataPath: options.userDataPath,
      needsMigration: options.needsMigration,
    })
  }).catch(async (error) => {
    stopDreamPower()
    if (!exited) {
      forceStop()
      await Promise.race([exit.promise, delay(5_000)])
    }
    throw error
  })

  // 261203 Red sidecar 已 ready：补投一次当前电源状态，owner 在首个 tick 前就有确定值。
  //   通常这里是「醒着」；只有启动途中真的捕获到 suspend 才为 true，恢复事件会照常把它翻回来。
  if (!exited) {
    try {
      child.postMessage({ type: "dream-power", suspended: powerSuspended })
    } catch {
      // 与监听器内同理：子进程刚退出时投递失败，退出事件已完成清理
    }
  }

  watchProjectAccess(lifetime.signal, (update) => {
    try {
      child.postMessage(update)
    } catch {
      // Process exit detaches the subscription. A replacement gets the full current snapshot.
    }
  })
  const detachComputer = exited ? undefined : bindComputerUse(child)
  const url = `http://${hostname}:${port}`
  const waitUntilHealthy = async (settings: { timeoutMs?: number } = {}) => {
    try {
      await waitForSidecarHealth({
        timeoutMs: settings.timeoutMs ?? SIDECAR_HEALTH_TIMEOUT_MS,
        signal: AbortSignal.any([options.signal, lifetime.signal]),
        check: (signal) => checkHealth(url, password, signal),
      })
    } catch {
      options.signal.throwIfAborted()
      throw startup.failure(lifetime.signal.aborted ? "exit" : "timeout")
    }
  }

  let stopping: Promise<void> | undefined

  return {
    listener: {
      stop: () => {
        if (stopping) return stopping
        lifetime.abort(new Error("Sidecar stopped"))
        stopDreamPower()
        detachComputer?.()
        if (exited) return Promise.resolve()
        child.postMessage({ type: "stop" })
        stopping = (async () => {
          await Promise.race([exit.promise.then(() => undefined), delay(SIDECAR_STOP_TIMEOUT)])
          if (!exited) forceStop()
          // 有界确认：等 sidecar 退出事件，最多再等 5 秒
          await Promise.race([exit.promise.then(() => undefined), delay(5_000)]).catch(() => undefined)
        })()
        return stopping
      },
      pid: child.pid,
    },
    health: { waitUntilHealthy },
  }
}

export async function checkHealth(url: string, password?: string | null, signal?: AbortSignal): Promise<boolean> {
  let healthUrl: URL
  try {
    healthUrl = new URL("/global/health", url)
  } catch {
    return false
  }

  const headers = new Headers()
  if (password) {
    const auth = Buffer.from(`redcode:${password}`).toString("base64")
    headers.set("authorization", `Basic ${auth}`)
  }

  try {
    const res = await fetch(healthUrl, {
      method: "GET",
      headers,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(3000)]) : AbortSignal.timeout(3000),
    })
    void res.body?.cancel().catch(() => undefined)
    return res.ok
  } catch {
    return false
  }
}

async function createSidecarEnv(): Promise<Record<string, string>> {
  const env = Object.fromEntries(
    Object.entries(process.env).flatMap(([key, value]) => (value === undefined ? [] : [[key, String(value)]])),
  )
  delete env.DEBUG
  const resources = bundledResources()
  delete env.REDSPACE_RESOURCES_DIR
  if (resources) {
    env.REDSPACE_RESOURCES_DIR = resources
    env.REDCODE_DISABLE_PLUGIN_DEP_INSTALL = "true"
  }
  // Only the local electron-vite dev server opts in; preview and packaged builds do not.
  if (!app.isPackaged && env.ELECTRON_RENDERER_URL) {
    env.REDCODE_EXPERIMENTAL_RUN_CODE ??= "true"
  }
  if (process.platform === "linux") delete env.LD_PRELOAD
  // 260608 Red sidecar 是 Node，只认 HTTP(S)_PROXY 环境变量、不读系统代理；Clash 等只设系统代理 →
  // sidecar 直连卡死（npm reify @opencode-ai/plugin 拖到 ~37s，冻住首页）。把系统代理注入 env 让其走代理。
  // Windows model requests consult Chromium as they dispatch, rather than freezing
  // the proxy that happened to be selected for the npm registry at launch.
  if (process.platform !== "win32" && !env.HTTP_PROXY && !env.http_proxy && !env.HTTPS_PROXY && !env.https_proxy) {
    const proxy = await resolveSystemProxyUrl()
    if (proxy) {
      env.HTTP_PROXY = proxy
      env.HTTPS_PROXY = proxy
    }
  }
  return env
}

// 260608 Red 用 Electron 解析 Windows 系统代理（Clash 设的就是这个），转成 npm/Node 认的 http://host:port
async function resolveSystemProxyUrl(): Promise<string | undefined> {
  try {
    const resolved = await session.defaultSession.resolveProxy("https://registry.npmjs.org")
    for (const entry of resolved.split(";")) {
      const part = entry.trim()
      if (!part || part === "DIRECT") continue
      const match = part.match(/^(?:PROXY|HTTPS)\s+(\S+)$/i)
      if (match) return `http://${match[1]}`
    }
  } catch {
    // 解析失败就当无代理、直连，与原行为一致
  }
  return undefined
}

/**
 * 把系统挂起/恢复转成 sidecar 的私有梦境电源命令。
 *
 * 261203 Red 只监听 suspend/resume：桌面端梦境整理不能依赖输入空闲、焦点、键盘或窗口可见性。
 * 每次 spawn 注册一份，调用方在进程退出、启动失败或主动 stop 时调用返回的函数移除；
 * app 未 ready 时 powerMonitor 不可用，直接返回空清理函数。
 */
export function watchDreamPower(send: (suspended: boolean) => void) {
  if (!app.isReady()) return () => {}
  const onSuspend = () => send(true)
  const onResume = () => send(false)
  powerMonitor.on("suspend", onSuspend)
  powerMonitor.on("resume", onResume)
  return () => {
    powerMonitor.off("suspend", onSuspend)
    powerMonitor.off("resume", onResume)
  }
}

function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

function serializeError(error: unknown) {
  if (error instanceof Error) return { message: error.message, stack: error.stack }
  return { message: String(error) }
}

function defer<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
