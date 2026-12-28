// 微信接力弹层：配对状态由桌面主进程持有，这里只轮询展示并转交操作。
// 打开期间每 1500ms 读一次，关闭即停；已经绑在别的会话上的连接只暴露标识与断开入口。
import { Show, createMemo, createResource, createSignal, onCleanup, onMount, useContext } from "solid-js"
import type { WeixinChatStatus, WeixinChatTarget } from "@/weixin-chat"
import { WeixinChatContext } from "./desktop-bridge"
import { chatToolsT as t, type ChatToolsKey } from "./chat-companion-tools.strings"
import "./chat-companion-tools.css"

const POLL_MS = 1500

type ActiveStatus = Extract<WeixinChatStatus, { id: string }>

const REASON_KEY: Record<NonNullable<ActiveStatus["reason"]>, ChatToolsKey> = {
  expired: "weixin.reason.expired",
  blocked: "weixin.reason.blocked",
  "already-bound": "weixin.reason.already-bound",
  network: "weixin.reason.network",
  auth: "weixin.reason.auth",
  session: "weixin.reason.session",
  reply: "weixin.reason.reply",
  send: "weixin.reason.send",
}

function sameTarget(status: ActiveStatus, target: WeixinChatTarget) {
  return (
    status.target.directory === target.directory &&
    status.target.sessionID === target.sessionID &&
    status.target.companionID === target.companionID
  )
}

export function WeixinRelayDialog(props: {
  target: WeixinChatTarget
  companionName?: string
  onClose: () => void
}) {
  const bridge = useContext(WeixinChatContext)
  let dialog!: HTMLDialogElement
  let disposed = false
  let timer: ReturnType<typeof setInterval> | undefined

  const [status, setStatus] = createSignal<WeixinChatStatus>()
  const [readFailed, setReadFailed] = createSignal(false)
  const [actionError, setActionError] = createSignal<ChatToolsKey>()
  const [busy, setBusy] = createSignal<"start" | "pin" | "stop">()
  const [pin, setPin] = createSignal("")
  const [pinFailed, setPinFailed] = createSignal(false)

  async function read() {
    if (!bridge || disposed) return
    try {
      const data = await bridge.status()
      if (disposed) return
      setStatus(data)
      setReadFailed(false)
    } catch {
      if (!disposed) setReadFailed(true)
    }
  }

  onMount(() => {
    if (!dialog.open) dialog.showModal()
    void read()
    timer = setInterval(() => void read(), POLL_MS)
  })
  onCleanup(() => {
    disposed = true
    if (timer !== undefined) clearInterval(timer)
    if (dialog?.open) dialog.close()
  })

  const views = createMemo(() => {
    const data = status()
    const active = data && data.phase !== "idle" ? data : undefined
    return {
      mine: active && sameTarget(active, props.target) ? active : undefined,
      foreign: active && !sameTarget(active, props.target) ? active : undefined,
    }
  })

  const pending = createMemo(() => {
    const mine = views().mine
    return mine && mine.phase !== "connected" && mine.phase !== "error" ? mine : undefined
  })

  const qrPayload = createMemo(() => {
    const mine = views().mine
    return mine?.phase === "qr" ? mine.qr : undefined
  })

  const [qr] = createResource(qrPayload, async (payload) => {
    try {
      const { toDataURL } = await import("qrcode")
      return await toDataURL(payload, {
        errorCorrectionLevel: "M",
        margin: 2,
        width: 256,
        color: { dark: "#111111", light: "#ffffff" },
      })
    } catch {
      throw new Error("QR unavailable")
    }
  })

  function close() {
    if (dialog.open) dialog.close()
    props.onClose()
  }

  async function start() {
    if (!bridge || busy()) return
    setBusy("start")
    setActionError(undefined)
    try {
      const data = await bridge.start(props.target)
      if (disposed) return
      setStatus(data)
      // start() 先确认再生成二维码；已被别的会话占用时立刻重读一次真实绑定。
      if (data.phase === "error" && data.reason === "already-bound") void read()
    } catch {
      if (!disposed) setActionError("weixin.startFailed")
    } finally {
      if (!disposed) setBusy(undefined)
    }
  }

  async function stop(id: string) {
    if (!bridge || busy()) return
    setBusy("stop")
    setActionError(undefined)
    try {
      await bridge.stop(id)
      if (disposed) return
      setStatus({ phase: "idle" })
      void read()
    } catch {
      if (!disposed) setActionError("weixin.disconnectFailed")
    } finally {
      if (!disposed) setBusy(undefined)
    }
  }

  async function submitPin(event: SubmitEvent, id: string) {
    event.preventDefault()
    const code = pin().trim()
    if (!bridge || !code || busy()) return
    setPin("")
    setBusy("pin")
    setPinFailed(false)
    try {
      await bridge.pin(id, code)
      if (!disposed) void read()
    } catch {
      if (!disposed) setPinFailed(true)
    } finally {
      if (!disposed) setBusy(undefined)
    }
  }

  function content() {
    if (!bridge) return <p role="status">{t("weixin.unavailable")}</p>
    if (readFailed())
      return (
        <div class="gui-v2-chat-tool-stack">
          <p role="alert">{t("weixin.readFailed")}</p>
          <button
            type="button"
            class="gui-v2-button"
            data-action="weixin-relay-retry"
            onClick={() => void read()}
          >
            {t("weixin.retry")}
          </button>
        </div>
      )
    const foreign = views().foreign
    if (foreign) {
      const label = foreign.target.sessionID.slice(-8)
      return (
        <div class="gui-v2-chat-tool-stack">
          <p>{t("weixin.foreignDescription", { session: label })}</p>
          <button
            type="button"
            class="gui-v2-button"
            data-action="weixin-relay-foreign-disconnect"
            disabled={!!busy()}
            onClick={() => void stop(foreign.id)}
          >
            {busy() === "stop" ? t("weixin.disconnecting") : t("weixin.foreignDisconnect", { session: label })}
          </button>
        </div>
      )
    }
    const mine = views().mine
    if (!mine) {
      if (!status()) return <p role="status">{t("weixin.reading")}</p>
      return (
        <div class="gui-v2-chat-tool-stack">
          <button
            type="button"
            class="gui-v2-button"
            data-action="weixin-relay-connect"
            disabled={!!busy()}
            onClick={() => void start()}
          >
            {busy() === "start" ? t("weixin.connecting") : t("weixin.connect")}
          </button>
        </div>
      )
    }
    if (mine.phase === "starting" || mine.phase === "scanned")
      return (
        <p role="status" aria-live="polite">
          {t(mine.phase === "starting" ? "weixin.connecting" : "weixin.scanned")}
        </p>
      )
    if (mine.phase === "qr")
      return (
        <div class="gui-v2-chat-tool-stack gui-v2-chat-tool-center">
          <Show
            when={!qr.error && qr()}
            fallback={
              <p class="gui-v2-chat-tool-note">{t(qr.error ? "weixin.qrFailed" : "weixin.qrPreparing")}</p>
            }
          >
            {(image) => (
              <img
                data-slot="weixin-relay-qr"
                src={image()}
                alt={t("weixin.qrAlt")}
                class="gui-v2-chat-tool-qr"
              />
            )}
          </Show>
          <p role="status" aria-live="polite" class="gui-v2-chat-tool-note">
            {t("weixin.qrHelp")}
          </p>
        </div>
      )
    if (mine.phase === "pin")
      return (
        <form
          class="gui-v2-chat-tool-stack"
          data-slot="weixin-relay-pin"
          onSubmit={(event) => void submitPin(event, mine.id)}
        >
          <label class="gui-v2-chat-tool-field">
            <span>{t("weixin.pinTitle")}</span>
            <input
              autofocus
              type="text"
              inputMode="numeric"
              autocomplete="one-time-code"
              data-slot="weixin-relay-pin-input"
              aria-label={t("weixin.pinTitle")}
              aria-invalid={pinFailed() ? "true" : undefined}
              value={pin()}
              onInput={(event) => setPin(event.currentTarget.value.replace(/\D/g, "").slice(0, 12))}
            />
          </label>
          <Show when={pinFailed()}>
            <p role="alert" class="gui-v2-chat-tool-error">
              {t("weixin.pinFailed")}
            </p>
          </Show>
          <button
            type="submit"
            class="gui-v2-button"
            data-action="weixin-relay-pin-submit"
            disabled={busy() === "pin" || !pin().trim()}
          >
            {t("weixin.pinSubmit")}
          </button>
        </form>
      )
    if (mine.phase === "connected")
      return (
        <div class="gui-v2-chat-tool-stack">
          <p role="status">{t("weixin.connected")}</p>
          <p class="gui-v2-chat-tool-note">{t("weixin.connectedHelp")}</p>
          <button
            type="button"
            class="gui-v2-button"
            data-action="weixin-relay-disconnect"
            disabled={!!busy()}
            onClick={() => void stop(mine.id)}
          >
            {busy() === "stop" ? t("weixin.disconnecting") : t("weixin.disconnect")}
          </button>
        </div>
      )
    return (
      <div class="gui-v2-chat-tool-stack">
        <p role="alert">{t(mine.reason ? REASON_KEY[mine.reason] : "weixin.startFailed")}</p>
        <div class="gui-v2-chat-tool-actions">
          <button
            type="button"
            class="gui-v2-button"
            data-action="weixin-relay-retry"
            disabled={!!busy()}
            onClick={() => void start()}
          >
            {t("weixin.retry")}
          </button>
          <Show when={mine.reason === "already-bound"}>
            <button
              type="button"
              class="gui-v2-button"
              data-action="weixin-relay-disconnect"
              disabled={!!busy()}
              onClick={() => void stop(mine.id)}
            >
              {t("weixin.disconnect")}
            </button>
          </Show>
        </div>
      </div>
    )
  }

  return (
    <dialog
      ref={dialog}
      class="gui-v2-chat-tool-dialog"
      data-slot="weixin-relay-dialog"
      aria-labelledby="gui-v2-weixin-title"
      onClose={() => props.onClose()}
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
    >
      <div class="gui-v2-chat-tool-card">
        <header class="gui-v2-chat-tool-head">
          <h2 id="gui-v2-weixin-title">{t("weixin.title")}</h2>
          <button
            type="button"
            class="gui-v2-chat-tool-close"
            data-action="weixin-relay-close"
            aria-label={t("close")}
            data-v2-tooltip={t("close")}
            onClick={close}
          >
            ×
          </button>
        </header>
        <div class="gui-v2-chat-tool-body">
          <p class="gui-v2-chat-tool-description">
            {t("weixin.description", { name: props.companionName ?? t("weixin.fallbackName") })}
          </p>
          {content()}
          <Show when={pending()}>
            {(item) => (
              <button
                type="button"
                class="gui-v2-button"
                data-action="weixin-relay-disconnect"
                disabled={!!busy()}
                onClick={() => void stop(item().id)}
              >
                {busy() === "stop" ? t("weixin.disconnecting") : t("weixin.disconnect")}
              </button>
            )}
          </Show>
          <Show when={actionError()}>
            {(key) => (
              <p role="alert" class="gui-v2-chat-tool-error">
                {t(key())}
              </p>
            )}
          </Show>
        </div>
      </div>
    </dialog>
  )
}
