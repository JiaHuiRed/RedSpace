import { restrictComputerMode } from "@redcode-ai/core/computer-use"
import type {
  ComputerAsk,
  ComputerCommand,
  ComputerHost,
  ComputerReply,
  ComputerState,
} from "@redcode-ai/core/computer-use"
import type { ComputerEvent, ComputerRequest } from "./computer-channel"
import { isTrustedRendererUrl } from "./renderer-url"

export type Client = { send: (channel: string, payload?: unknown) => void; isDestroyed(): boolean }
type Owner = {
  grant: number
  client: Client
  sessionID: string
  state: ComputerState
  shortcut?: string
  interrupt?: number
  epoch: number
}
const off: ComputerState = { phase: "off" }

export function localComputerPage(value: string) {
  if (!isTrustedRendererUrl(value)) return false
  const url = new URL(value)
  return (
    url.pathname === "/v2.html" &&
    (url.protocol === "oc:" || ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
  )
}

export function validComputerCommand(value: ComputerCommand, url: string) {
  if (!value || typeof value.sessionID !== "string" || !/^ses_[a-zA-Z0-9_-]{1,128}$/.test(value.sessionID)) return false
  // The owner can always take control back, including after switching tabs.
  if (value.type === "pause" || value.type === "close" || value.type === "resume" || value.type === "guide-clear")
    return true
  if (value.type === "start" || value.type === "mode" || value.type === "elevate") {
    if (value.mode !== "plan" && value.mode !== "redmind" && value.mode !== "auto") return false
    // Deliver the owner's role change even if a tab switch overtakes it. A mode
    // update may lower the ceiling, but only a separate approval can raise it.
    if (value.type === "mode") return true
  }
  if (new URL(url).hash.match(/^#(?:code|chat|home)\/[^/]+\/([^/?#]+)(?:\?.*)?$/)?.[1] !== value.sessionID) return false
  const valid = (id: string) => typeof id === "string" && id.length > 0 && id.length <= 1024
  if (value.type === "start") return valid(value.windowID)
  if (value.type === "elevate" || value.type === "preview") return true
  if (value.type === "guide-find")
    return typeof value.name === "string" && value.name.length > 0 && value.name.length <= 80
  if (value.type === "guide-show") return typeof value.candidate === "string" && /^[0-9a-f-]{36}$/.test(value.candidate)
  if (value.type === "windows") return valid(value.appID)
  return value.type === "apps"
}

export function computerPrompt(request: ComputerAsk): { message: string; options: string[] } | undefined {
  if (typeof request.message !== "string" || request.message.length > 4096) return
  if (!Array.isArray(request.options) || !request.options.length || request.options.length > 12) return
  if (!request.options.every((label) => typeof label === "string" && label.length <= 1000)) return
  return {
    message: request.message,
    options: request.options.map((label) => label.replace(/[\p{Cc}\p{Cf}]/gu, " ")),
  }
}

export function createComputerControl(deps: {
  ask: (request: ComputerAsk, signal: AbortSignal, client: Client) => Promise<number | undefined>
  ownWindow: (id: string) => boolean
  register: (pause: () => void) => string | undefined
  unregister: (shortcut: string) => void
}) {
  let owner: Owner | undefined
  let send: ((request: ComputerRequest) => void) | undefined
  let serial = 0
  let watchdog: ReturnType<typeof setTimeout> | undefined
  const dialogs = new Map<number, AbortController>()
  const waiting = new Map<number, (reply: ComputerReply) => void>()

  function cancelDialogs() {
    for (const [id, dialog] of dialogs) {
      dialogs.delete(id)
      dialog.abort()
      // The sidecar may still be awaiting this prompt. Its signal and our
      // cancellation race, so both ends settle a given request at most once.
      post({ type: "computer-answer", id })
    }
  }

  function publish(state: ComputerState) {
    const current = owner
    if (!current) return
    if (state.phase === "off") {
      owner = undefined
      clearTimeout(watchdog)
      if (current.shortcut) deps.unregister(current.shortcut)
    } else {
      state = { ...state, shortcut: current.shortcut }
    }
    if (
      state.phase === "off" ||
      state.phase === "paused" ||
      state.mode !== current.state.mode ||
      state.requested !== current.state.requested
    ) {
      current.epoch++
      cancelDialogs()
    }
    current.state = state
    if (!current.client.isDestroyed()) current.client.send("computer:state", state)
  }

  function disconnect() {
    send = undefined
    const error = "电脑操作连接已断开"
    publish({ phase: "off", reason: error })
    for (const finish of waiting.values()) finish({ state: off, error })
  }

  function post(message: ComputerRequest) {
    try {
      send?.(message)
    } catch {
      disconnect()
    }
  }

  function end(client?: Client) {
    if (!owner || (client && owner.client !== client)) return
    post({ type: "computer-command", id: ++serial, command: { type: "close", sessionID: owner.sessionID } })
    publish(off)
  }

  function arm() {
    clearTimeout(watchdog)
    watchdog = setTimeout(() => end(), 20_000)
  }

  async function command(client: Client, command: ComputerCommand): Promise<ComputerReply> {
    if (!send) return { state: off, error: "本地服务尚未连接" }
    const id = ++serial
    if (!owner) {
      if (command.type !== "apps") return { state: off, error: "请先选择应用" }
      const sessionID = command.sessionID
      owner = {
        grant: id,
        epoch: 0,
        client,
        sessionID,
        state: { phase: "setup", sessionID },
        shortcut: deps.register(pause),
      }
      publish(owner.state)
      arm()
    }
    if (owner.client !== client || owner.sessionID !== command.sessionID) {
      return { state: owner.client === client ? owner.state : off, error: "另一窗口或会话正在使用电脑操作" }
    }
    if (command.type === "start" && deps.ownWindow(command.windowID)) {
      return { state: owner.state, error: "不能将 RedSpace 自身选为目标窗口" }
    }
    const current = owner
    if (command.type === "elevate") {
      if (current.state.phase !== "active" || current.interrupt !== undefined)
        return { state: current.state, error: "请先恢复电脑操作并等待模式同步完成" }
      if (
        !current.state.requested ||
        command.mode !== restrictComputerMode(current.state.cap ?? "auto", current.state.requested)
      )
        return { state: current.state, error: "会话模式已变更，请重新确认" }
    }
    if (command.type === "preview" && (current.state.phase !== "active" || current.interrupt !== undefined))
      return { state: current.state, error: "窗口预览不可用" }
    // A role change or pause overtakes any pending ask. Reject in-flight
    // questions until the sidecar has processed the latest change.
    const interrupt =
      command.type === "pause" ||
      command.type === "close" ||
      (command.type === "mode" && (current.interrupt !== undefined || command.mode !== current.state.requested))
    if (interrupt) {
      current.interrupt = id
      current.epoch++
    }
    const epoch = current.epoch
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        if (owner === current) end()
        waiting.get(id)?.({ state: off, error: "电脑操作请求超时" })
      }, 120_000)
      waiting.set(id, (reply) => {
        waiting.delete(id)
        clearTimeout(timeout)
        if (current.interrupt === id) current.interrupt = undefined
        if (owner === current && reply.state.phase === "off") publish(reply.state)
        if (
          (reply.preview || reply.guide) &&
          ((reply.preview && command.type !== "preview") ||
            (reply.guide && command.type !== "guide-find" && command.type !== "guide-show") ||
            epoch !== current.epoch ||
            owner !== current ||
            current.interrupt !== undefined ||
            current.state.phase !== "active" ||
            client.isDestroyed())
        )
          return resolve({ state: current.state })
        if (command.type === "windows" && reply.choices) {
          reply = { ...reply, choices: reply.choices.filter((window) => !deps.ownWindow(window.id)) }
        }
        resolve({ ...reply, state: current.state })
      })
      post({ type: "computer-command", id, command })
      // Revoke first, then send an explicit non-approval to any orphaned asks.
      if (interrupt) cancelDialogs()
    })
  }

  function pause() {
    if (owner) void command(owner.client, { type: "pause", sessionID: owner.sessionID })
  }

  function receive(message: ComputerEvent) {
    if (message.type === "computer-reply") return waiting.get(message.id)?.(message.reply)
    if (message.type === "computer-dismiss") {
      dialogs.get(message.id)?.abort()
      dialogs.delete(message.id)
      return
    }
    if (message.type === "computer-state") {
      if (message.grant === owner?.grant) publish(message.state)
      return
    }
    if (message.type !== "computer-ask") return
    const { id, request } = message
    if (
      message.grant !== owner?.grant ||
      owner.interrupt !== undefined ||
      owner.state.phase === "paused" ||
      owner.client.isDestroyed()
    ) {
      post({ type: "computer-answer", id })
      return
    }
    const controller = new AbortController()
    dialogs.set(id, controller)
    void deps.ask(request, controller.signal, owner.client).then((answer) => {
      if (dialogs.get(id) !== controller) return
      dialogs.delete(id)
      post({ type: "computer-answer", id, answer })
    })
  }

  return {
    connect(postMessage: (message: ComputerRequest) => void) {
      if (send) disconnect()
      send = postMessage
      return {
        receive: (event: ComputerEvent) => {
          if (send === postMessage) receive(event)
        },
        disconnect: () => {
          if (send === postMessage) disconnect()
        },
      }
    },
    state: (client: Client) => (owner?.client === client ? owner.state : off),
    heartbeat(client: Client) {
      if (owner?.client !== client) return
      arm()
      post({ type: "computer-heartbeat" })
    },
    command,
    pause,
    end,
  }
}
