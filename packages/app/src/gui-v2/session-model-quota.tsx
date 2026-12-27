import type { ProviderQuota } from "@redcode-ai/sdk/v2/client"
import { For, Show, createMemo, type Component } from "solid-js"
import { guiV2Locale } from "./strings"
import { sessionModelIntl, sessionModelT } from "./session-model.strings"

type QuotaWindow = NonNullable<ProviderQuota["primary"]>
type QuotaPercent = QuotaWindow["usedPercent"]

function finitePercent(value: QuotaPercent) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function formatPercent(value: number) {
  const format = (n: number) => n.toLocaleString(sessionModelIntl[guiV2Locale], { maximumFractionDigits: 1 })
  if (value > 0 && value < 0.1) return "<" + format(0.1)
  if (value > 99.9 && value < 100) return ">" + format(99.9)
  return format(value)
}

// 设计稿的额度行：窗口名 + 「已用 x% · 剩余 y%」。窗口完全来自 ProviderQuota 的真实
// 字段，usedPercent 不是有限数字就整行不渲染——缺数据不造。
function quotaRows(quota: ProviderQuota) {
  const windows: Array<[string, QuotaWindow | undefined]> = [
    [sessionModelT("quota.window.primary"), quota.primary],
    [sessionModelT("quota.window.secondary"), quota.secondary],
    [sessionModelT("quota.window.monthly"), quota.monthly],
    [quota.reserveName || sessionModelT("quota.window.reserve"), quota.reserve],
  ]
  return windows.flatMap(([label, window]) => {
    const used = window ? finitePercent(window.usedPercent) : undefined
    if (used === undefined) return []
    return [
      {
        label,
        value: sessionModelT("quota.used", {
          percent: formatPercent(used),
          rest: formatPercent(Math.max(0, 100 - used)),
        }),
      },
    ]
  })
}

/**
 * 供应商套餐额度的共享展示：模型选择器的悬停提示和弹层底部用同一份 DOM。
 * 只消费 /provider/quota 的真实快照；同一供应商多账号时按 V1 文案说明不猜数字。
 */
export const ModelQuotaPanel: Component<{
  title: string
  quotas: readonly ProviderQuota[]
}> = (props) => {
  const rows = createMemo(() => (props.quotas.length === 1 ? quotaRows(props.quotas[0]!) : []))
  const note = createMemo(() => {
    if (props.quotas.length > 1) return sessionModelT("quota.multiAccount")
    if (rows().length === 0) return sessionModelT("quota.empty")
    return undefined
  })
  return (
    <div class="gui-v2-model-quota" data-slot="model-quota">
      <p class="gui-v2-model-quota-title">{props.title}</p>
      <For each={rows()}>
        {(row) => (
          <p class="gui-v2-model-quota-row">
            <span>{row.label}</span>
            <b>{row.value}</b>
          </p>
        )}
      </For>
      <Show when={note()}>{(text) => <p class="gui-v2-model-quota-note">{text()}</p>}</Show>
    </div>
  )
}
