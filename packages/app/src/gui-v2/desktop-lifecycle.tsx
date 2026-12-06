import { createSignal, Show } from "solid-js"
import { guiV2Locale } from "./strings"

export type DesktopUpdate = {
  available: boolean
  status: "available" | "current" | "disabled" | "failed"
  version?: string
}
export type DesktopLifecycle = {
  checkDesktopUpdate?: () => Promise<DesktopUpdate>
  installDesktopUpdate?: () => Promise<boolean>
  subscribeDesktopMenu?: (receive: (command: string) => void) => () => void
  notifyTask?: (title: string, text: string, open: () => void) => Promise<boolean>
  networkGeneration?: number
  displayActive?: boolean
  sidecarFailure?: { reason: string; retry: () => Promise<void> }
}

const copy = {
  en: {
    stopped: "The local service stopped.",
    restart: "Restart service",
    failed: "Could not restart the service. Try again.",
  },
  zh: { stopped: "本地服务已停止。", restart: "重新启动服务", failed: "服务未能重新启动，可以再试一次。" },
  ja: {
    stopped: "ローカルサービスが停止しました。",
    restart: "サービスを再起動",
    failed: "再起動できませんでした。もう一度お試しください。",
  },
}[guiV2Locale]

export function SidecarNotice(props: { failure: NonNullable<DesktopLifecycle["sidecarFailure"]> }) {
  const [phase, setPhase] = createSignal<"idle" | "retrying" | "error">("idle")
  async function retry() {
    if (phase() === "retrying") return
    setPhase("retrying")
    try {
      await props.failure.retry()
      setPhase("idle")
    } catch {
      setPhase("error")
    }
  }
  return (
    <div class="gui-v2-state" data-slot="sidecar-failed" role="alert">
      <strong>{copy.stopped}</strong>
      <p>{props.failure.reason}</p>
      <button class="gui-v2-button" type="button" disabled={phase() === "retrying"} onClick={retry}>
        {copy.restart}
      </button>
      <Show when={phase() === "error"}>{copy.failed}</Show>
    </div>
  )
}
