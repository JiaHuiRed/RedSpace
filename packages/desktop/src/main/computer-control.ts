import type { MessageBoxOptions } from "electron"
import type {
  ComputerAsk,
  ComputerCommand,
  ComputerHost,
  ComputerReply,
  ComputerState,
} from "@redcode-ai/core/computer-use"
import type { ComputerEvent, ComputerRequest } from "./computer-channel"
import { isTrustedRendererUrl } from "./renderer-url"

type Client = { send(channel: string, state: ComputerState): void; isDestroyed(): boolean }
type Owner = { grant: number; client: Client; sessionID: string; state: ComputerState; shortcut?: string }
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
  if (value.type === "pause" || value.type === "close" || value.type === "resume") return true
  if (new URL(url).hash.match(/^#code\/[^/]+\/([^/?#]+)(?:\?.*)?$/)?.[1] !== value.sessionID) return false
  const valid = (id: string) => typeof id === "string" && id.length > 0 && id.length <= 1024
  if (value.type === "start") return valid(value.windowID) && (value.mode === "observe" || value.mode === "click")
  if (value.type === "windows") return valid(value.appID)
  return value.type === "apps"
}

export async function askComputerPermission(
  { message, options }: ComputerAsk,
  signal: AbortSignal,
  show: (options: MessageBoxOptions) => Promise<{ response: number }>,
) {
  if (signal.aborted || !options.length || options.length > 12) return
  // Never let application titles or option labels inject dialog accelerators.
  const labels = options.map((label) => label.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/&/g, "&&"))
  const result = await show({
    type: "question",
    title: "RedSpace · 电脑操作",
    message,
    buttons: ["取消", ...labels],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    signal,
  })
  if (!signal.aborted && result.response > 0 && result.response <= options.length) return result.response - 1
}

export function createComputerControl(deps: {
  ask: ComputerHost["ask"]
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
    for (const dialog of dialogs.values()) dialog.abort()
    dialogs.clear()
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
    if (state.phase === "off" || state.phase === "paused") cancelDialogs()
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
      owner = { grant: id, client, sessionID, state: { phase: "setup", sessionID }, shortcut: deps.register(pause) }
      publish(owner.state)
      arm()
    }
    if (owner.client !== client || owner.sessionID !== command.sessionID) {
      return { state: owner.client === client ? owner.state : off, error: "另一窗口或会话正在使用电脑操作" }
    }
    if (command.type === "start" && deps.ownWindow(command.windowID)) {
      return { state: owner.state, error: "不能将 RedSpace 自身选为目标窗口" }
    }
    if (command.type === "pause" || command.type === "close") cancelDialogs()
    const current = owner
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        if (owner === current) end()
        waiting.get(id)?.({ state: off, error: "电脑操作请求超时" })
      }, 120_000)
      waiting.set(id, (reply) => {
        waiting.delete(id)
        clearTimeout(timeout)
        if (owner === current && reply.state.phase === "off") publish(reply.state)
        if (command.type === "windows" && reply.choices) {
          reply = { ...reply, choices: reply.choices.filter((window) => !deps.ownWindow(window.id)) }
        }
        resolve({ ...reply, state: current.state })
      })
      post({ type: "computer-command", id, command })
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
    if (message.grant !== owner?.grant || owner.state.phase === "paused" || owner.client.isDestroyed()) {
      post({ type: "computer-answer", id })
      return
    }
    const controller = new AbortController()
    dialogs.set(id, controller)
    void deps
      .ask(request, controller.signal)
      .catch(() => undefined)
      .then((answer) => {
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
