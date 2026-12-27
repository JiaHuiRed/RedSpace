import { describeStartup } from "../main/sidecar-startup"
import type { ElectronAPI, SidecarState, WindowDisplayState } from "../preload/types"

// 旧 preload 可能只有配对接口。设置页和会话清理都需要完整的审批接口。
export function mobileGatewayForWindow(serverKey: string, api: Partial<ElectronAPI>) {
  if (serverKey !== "desktop:local" && serverKey !== "sidecar") return
  if (
    typeof api.getMobileGatewayStatus !== "function" ||
    typeof api.startMobileGateway !== "function" ||
    typeof api.refreshMobileGatewayPairingCode !== "function" ||
    typeof api.stopMobileGateway !== "function" ||
    typeof api.revokeMobileGatewayDevice !== "function" ||
    typeof api.delegateMobileGatewayApproval !== "function" ||
    typeof api.stopMobileGatewayApproval !== "function"
  ) return

  return {
    getMobileGatewayStatus: api.getMobileGatewayStatus,
    startMobileGateway: api.startMobileGateway,
    refreshMobileGatewayPairingCode: api.refreshMobileGatewayPairingCode,
    stopMobileGateway: api.stopMobileGateway,
    revokeMobileGatewayDevice: api.revokeMobileGatewayDevice,
    delegateMobileGatewayApproval: api.delegateMobileGatewayApproval,
    stopMobileGatewayApproval: api.stopMobileGatewayApproval,
  }
}

/**
 * 261205 Red GUI V2 审计 F13/F14：desktop 适配层把现有 preload 信号翻译成 shell 契约。
 *
 * - networkGeneration 由 v2.tsx 自己计数，不经过这里；
 * - displayActive 只读原生命中/隐藏/恢复状态（遮挡计算仍按旧补偿关闭）；
 * - sidecarFailure 只在自动恢复进入 failed 时出现。failed 原因只接受 supervisor 自己
 *   产生的固定模板；spawn 错误、路径、网络消息等一律不搬到界面，统一给可重试的简述。
 */
export type SidecarFailure = {
  reason: string
  retry: () => Promise<void>
}

// sidecar-supervisor.ts 的 fail() 只产生这两种原因（计数 + 时间窗），不含路径或凭据。
const FAILED_REASON_PATTERNS = [/^restarted \d+ times within \d+ms$/, /^gave up after \d+ restart attempts$/]

const UNKNOWN_FAILURE_REASON = "sidecar recovery stopped"

export function safeSidecarReason(reason: string | undefined): string {
  if (!reason) return UNKNOWN_FAILURE_REASON
  return FAILED_REASON_PATTERNS.some((pattern) => pattern.test(reason)) ? reason : UNKNOWN_FAILURE_REASON
}

export function sidecarFailure(
  state: SidecarState,
  retry: () => Promise<void>,
  locale: "zh" | "en" = "en",
): SidecarFailure | undefined {
  if (state.phase !== "failed") return
  const detail = state.failure && describeStartup(state.failure, locale)
  let reason = safeSidecarReason(state.reason)
  const count = reason.match(/\d+/)?.[0]
  if (locale === "zh") {
    reason = !count ? "已停止自动重启。" : reason.startsWith("gave up")
      ? "已尝试重启 " + count + " 次。"
      : "短时间内已重启 " + count + " 次，已暂停自动重启。"
  } else if (detail) {
    reason = count ? "Automatic restarts stopped after " + count + " attempts." : "Automatic restarts stopped."
  }
  return { reason: detail ? detail + (locale === "en" ? " " : "") + reason : reason, retry }
}

type HostSignalSource<T> = {
  get: () => Promise<T>
  on: (cb: (state: T) => void) => () => void
}

/**
 * 「订阅先行、首读在后」的统一契约（F13 晚挂载首读、F14 窗口显示状态共用）。
 *
 * 基线取订阅前的版本：只要订阅期间或首读返回前已经收到较新的原生事件，这次首读就
 * 不应用，避免迟到的初始 IPC 覆盖新事件。清理后不再应用任何回调（包括已排队的事件
 * 与尚未返回的首读）。只有订阅、没有首读（或无头 e2e 的最小 window.api）时退化为
 * 纯订阅或 no-op，不阻塞 shell 启动。
 */
export function trackHostSignal<T>(source: Partial<HostSignalSource<T>>, apply: (state: T) => void): () => void {
  const subscribe = source.on
  if (typeof subscribe !== "function") return () => {}

  let active = true
  let revision = 0
  const initial = revision
  const off = subscribe((state) => {
    if (!active) return
    revision += 1
    apply(state)
  })
  const read = source.get
  if (typeof read === "function") {
    void read().then(
      (state) => {
        if (active && revision === initial) apply(state)
      },
      // 首读失败不阻塞事件订阅：后续原生事件仍会带来状态。
      () => undefined,
    )
  }
  return () => {
    active = false
    off()
  }
}

type WindowDisplaySource = {
  getWindowDisplayState: () => Promise<WindowDisplayState>
  onWindowDisplayState: (cb: (state: WindowDisplayState) => void) => () => void
}

export function trackWindowDisplayState(
  source: Partial<WindowDisplaySource>,
  apply: (state: WindowDisplayState) => void,
): () => void {
  return trackHostSignal({ get: source.getWindowDisplayState, on: source.onWindowDisplayState }, apply)
}
