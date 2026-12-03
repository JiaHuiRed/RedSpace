import { Show, createMemo, createResource, createSignal } from "solid-js"
import { useMutation, useQuery, useQueryClient } from "@tanstack/solid-query"
import * as QRCode from "qrcode"
import { Button } from "@redcode-ai/ui/button"
import { Dialog } from "@redcode-ai/ui/dialog"
import { TextField } from "@redcode-ai/ui/text-field"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import type { WeixinChatBridge, WeixinChatStatus, WeixinChatTarget } from "@/weixin-chat"

type DialogProps = {
  // Captured when the menu entry opens the dialog: later session switches must not retarget pairing.
  target: WeixinChatTarget
  companionName: string
  sessionTitle: string
}

type ActiveStatus = Extract<WeixinChatStatus, { id: string }>

const isTarget = (status: ActiveStatus, target: WeixinChatTarget) =>
  status.target.directory === target.directory &&
  status.target.sessionID === target.sessionID &&
  status.target.companionID === target.companionID

export function WeixinChatDialog(props: DialogProps) {
  const t = useLanguage().t
  const platform = usePlatform()
  return (
    <Dialog title={t("chat.weixin.title")} description={`${props.companionName}: ${props.sessionTitle}`} fit>
      <WeixinChatPanel {...props} bridge={platform.weixinChat} />
    </Dialog>
  )
}

export function WeixinChatPanel(props: DialogProps & { bridge?: WeixinChatBridge }) {
  const t = useLanguage().t
  const queryClient = useQueryClient()
  const key = ["weixin-chat", props.target.directory, props.target.sessionID, props.target.companionID] as const
  const [pin, setPin] = createSignal("")
  const [pinBusy, setPinBusy] = createSignal(false)
  const [pinError, setPinError] = createSignal(false)
  const start = useMutation(() => ({
    onMutate: () => queryClient.cancelQueries({ queryKey: key }),
    mutationFn: () => props.bridge!.start(props.target),
    onSuccess: (data) => {
      queryClient.setQueryData(key, data)
      if (data.phase === "error" && data.reason === "already-bound") void queryClient.refetchQueries({ queryKey: key })
    },
  }))
  const stop = useMutation(() => ({
    onMutate: () => queryClient.cancelQueries({ queryKey: key }),
    mutationFn: (id: string) => props.bridge!.stop(id),
    onSuccess: () => {
      queryClient.setQueryData(key, { phase: "idle" } as WeixinChatStatus)
      void queryClient.refetchQueries({ queryKey: key })
    },
  }))
  const status = useQuery(() => ({
    queryKey: key,
    queryFn: () => props.bridge!.status(),
    enabled: !!props.bridge,
    retry: false,
    gcTime: 0,
    // start() acknowledges before the QR exists. Keep polling while the dialog is mounted.
    refetchInterval: 1500,
  }))
  const views = createMemo(() => {
    const data = status.data
    const active = data && data.phase !== "idle" ? data : undefined
    return {
      active,
      mine: active && isTarget(active, props.target) ? active : undefined,
      foreign: active && !isTarget(active, props.target) ? active : undefined,
    }
  })
  const qrPayload = createMemo(() => {
    const data = views().mine
    return data?.phase === "qr" ? data.qr : undefined
  })
  const pending = createMemo(() => {
    const data = views().mine
    return data && data.phase !== "connected" && data.phase !== "error" ? data : undefined
  })
  const [qr] = createResource(qrPayload, async (payload) => {
    try {
      return await QRCode.toDataURL(payload, {
        errorCorrectionLevel: "M",
        margin: 2,
        width: 256,
        color: { dark: "#111111", light: "#ffffff" },
      })
    } catch {
      throw new Error("QR unavailable")
    }
  })
  const busy = () => start.isPending || pinBusy() || stop.isPending
  const stage = createMemo(() => {
    if (!props.bridge) return "unavailable"
    if (status.isPending) return "reading"
    if (status.isError) return "error"
    const data = views()
    const item = data.foreign ?? data.mine
    return item ? `${item.id}|${item.target.sessionID}|${item.phase}|${item.reason ?? ""}` : "idle"
  })
  const submitPin = (event: SubmitEvent, id: string) => {
    event.preventDefault()
    const code = pin().trim()
    if (!code || pinBusy()) return
    setPin("")
    setPinBusy(true)
    setPinError(false)
    void props
      .bridge!.pin(id, code)
      .then(() => queryClient.refetchQueries({ queryKey: key }))
      .catch(() => setPinError(true))
      .finally(() => setPinBusy(false))
  }
  const content = () => {
    if (!props.bridge) return <p role="status">{t("chat.weixin.unavailable")}</p>
    if (status.isPending) return <p role="status">{t("chat.weixin.reading")}</p>
    if (status.isError)
      return (
        <div class="flex flex-col items-start gap-2">
          <p role="alert">{t("chat.weixin.readFailed")}</p>
          <Button variant="secondary" onClick={() => void queryClient.refetchQueries({ queryKey: key })}>{t("chat.weixin.retry")}</Button>
        </div>
      )
    const other = views().foreign
    if (other)
      return (
        <div class="flex flex-col items-start gap-3">
          <p class="text-12-regular text-text-weak">
            {t("chat.weixin.foreignDescription", { session: other.target.sessionID.slice(-8) })}
          </p>
          <Button
            variant="secondary"
            disabled={busy()}
            data-testid="weixin-foreign-disconnect"
            onClick={() => stop.mutate(other.id)}
          >
            {t("chat.weixin.foreignDisconnect", { session: other.target.sessionID.slice(-8) })}
          </Button>
        </div>
      )
    const current = views().mine
    if (!current)
      return (
        <div class="flex flex-col items-start gap-3">
          <Button variant="primary" disabled={busy()} data-testid="weixin-connect" onClick={() => start.mutate()}>
            {t(start.isPending ? "chat.weixin.connecting" : "chat.weixin.connect")}
          </Button>
        </div>
      )
    if (current.phase === "starting" || current.phase === "scanned")
      return (
        <p role="status" aria-live="polite">
          {t(current.phase === "starting" ? "chat.weixin.connecting" : "chat.weixin.scanned")}
        </p>
      )
    if (current.phase === "qr")
      return (
        <div class="flex flex-col items-center gap-3">
          <Show
            when={!qr.error && qr()}
            fallback={
              <p class="text-12-regular text-text-weak">
                {t(qr.error ? "chat.weixin.qrFailed" : "chat.weixin.qrPreparing")}
              </p>
            }
          >
            {(image) => (
              <img data-testid="weixin-qr" src={image()} alt={t("chat.weixin.qrAlt")} class="size-60 rounded-md bg-white p-2" />
            )}
          </Show>
          <p role="status" aria-live="polite" class="text-12-regular text-text-weak">
            {t("chat.weixin.qrHelp")}
          </p>
        </div>
      )
    if (current.phase === "pin")
      return (
        <form class="flex w-full flex-col items-start gap-3" onSubmit={(event) => submitPin(event, current.id)}>
          <TextField
            autofocus
            label={t("chat.weixin.pinTitle")}
            value={pin()}
            inputMode="numeric"
            autocomplete="one-time-code"
            onChange={(value) => setPin(value.replace(/\D/g, "").slice(0, 12))}
            error={pinError() ? t("chat.weixin.pinFailed") : undefined}
          />
          <Button type="submit" variant="primary" disabled={pinBusy() || !pin().trim()} data-testid="weixin-pin-submit">
            {t("chat.weixin.pinSubmit")}
          </Button>
        </form>
      )
    if (current.phase === "connected")
      return (
        <div class="flex flex-col items-start gap-3">
          <p role="status">{t("chat.weixin.connected")}</p>
          <p class="text-12-regular text-text-weak">{t("chat.weixin.connectedHelp")}</p>
          <Button variant="secondary" disabled={busy()} data-testid="weixin-disconnect" onClick={() => stop.mutate(current.id)}>
            {t(stop.isPending ? "chat.weixin.disconnecting" : "chat.weixin.disconnect")}
          </Button>
        </div>
      )
    return (
      <div class="flex flex-col items-start gap-3">
        <p role="alert">{t(current.reason ? `chat.weixin.reason.${current.reason}` : "chat.weixin.startFailed")}</p>
        <div class="flex flex-wrap items-center gap-2">
          <Button variant="primary" disabled={busy()} data-testid="weixin-retry" onClick={() => start.mutate()}>
            {t("chat.weixin.retry")}
          </Button>
          <Show when={current.reason === "already-bound"}>
            <Button variant="ghost" disabled={busy()} data-testid="weixin-disconnect" onClick={() => stop.mutate(current.id)}>
              {t("chat.weixin.disconnect")}
            </Button>
          </Show>
        </div>
      </div>
    )
  }
  return (
    <div class="flex max-h-[70vh] flex-col gap-4 overflow-y-auto px-5 pb-5" data-testid="weixin-panel">
      <p class="text-12-regular text-text-weak">{t("chat.weixin.description", { name: props.companionName })}</p>
      <Show when={stage()} keyed>{(value) => content()}</Show>
      <Show when={pending()}>
        {(data) => (
          <Button variant="ghost" disabled={busy()} data-testid="weixin-disconnect" onClick={() => stop.mutate(data().id)}>
            {t(stop.isPending ? "chat.weixin.disconnecting" : "chat.weixin.disconnect")}
          </Button>
        )}
      </Show>
      <Show when={(start.isError && !views().active) || stop.isError}>
        <p role="alert">{t(stop.isError ? "chat.weixin.disconnectFailed" : "chat.weixin.startFailed")}</p>
      </Show>
    </div>
  )
}
