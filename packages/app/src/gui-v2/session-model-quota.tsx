import type { ProviderQuota } from "@redcode-ai/sdk/v2/client"
import { For, Show, createMemo, type Component } from "solid-js"
import { sessionModelT } from "./session-model.strings"
import { quotaRows } from "./session-quota"

/**
 * 供应商套餐额度的共享展示：模型选择器的悬停提示和弹层底部用同一份 DOM。
 * 同一供应商有多份账号快照时，引导去上下文面板分开查看。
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
            <b>{sessionModelT("quota.used", { percent: row.usedText, rest: row.remainingText })}</b>
          </p>
        )}
      </For>
      <Show when={note()}>{(text) => <p class="gui-v2-model-quota-note">{text()}</p>}</Show>
    </div>
  )
}
