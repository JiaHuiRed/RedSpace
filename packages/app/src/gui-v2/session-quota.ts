import type { OpencodeClient, ProviderQuota } from "@redcode-ai/sdk/v2/client"
import { mergeQuota, quotaWindows, startQuotaRead } from "@redcode-ai/core/util/quota"
import { createSignal, onCleanup, untrack } from "solid-js"
import type { SessionFeed } from "./session-feed"
import { sessionModelT } from "./session-model.strings"

type QuotaFeed = Pick<SessionFeed, "subscribe" | "subscribeConnected">
export type SessionQuota = ReturnType<typeof createSessionQuota>

export function quotaRows(quota: ProviderQuota) {
  return quotaWindows(quota).map((row) => {
    const duration = row.period && sessionModelT(`quota.window.${row.period.unit}`, { count: row.period.value })
    const label = row.key === "reserve"
      ? [quota.reserveName || sessionModelT("quota.window.reserve"), duration].filter(Boolean).join(" · ")
      : duration ? sessionModelT("quota.window.duration", { duration }) : sessionModelT(`quota.window.${row.key}`)
    return { ...row, label }
  })
}

/** 每个阅读器共用一份快照。切换模型只改变筛选条件，不发请求，也不另开事件流。 */
export function createSessionQuota(client: OpencodeClient, directory: string, feed?: QuotaFeed) {
  const [items, setItems] = createSignal<ProviderQuota[]>([])
  let controller = new AbortController()
  let lastRead = -Infinity
  let pending = false

  async function load(maxAgeMs: number) {
    if (pending || controller.signal.aborted || Date.now() - lastRead < maxAgeMs) return
    lastRead = Date.now()
    pending = true
    const signal = controller.signal
    const finish = startQuotaRead(untrack(items))
    try {
      const { data } = await client.provider.quota({ directory }, { signal, throwOnError: false })
      if (signal.aborted || !Array.isArray(data)) return
      setItems((current) => finish(data, current))
    } catch {
      // 离线时保留上一份真实快照。
    } finally {
      if (!signal.aborted) pending = false
    }
  }

  function invalidate() {
    // Only readers that already requested quota should do network work here.
    const active = lastRead !== -Infinity || untrack(items).length > 0
    controller.abort()
    controller = new AbortController()
    lastRead = -Infinity
    pending = false
    setItems([])
    if (active) void load(0)
  }
  if (typeof window !== "undefined") window.addEventListener("gui-v2:catalog-changed", invalidate)
  const off = feed?.subscribe((event) => {
    if (event.type !== "provider.quota.updated") return
    setItems((current) => mergeQuota(current, event.properties))
  })
  const connected = feed?.subscribeConnected?.(() => void load(0))
  onCleanup(() => {
    if (typeof window !== "undefined") window.removeEventListener("gui-v2:catalog-changed", invalidate)
    controller.abort()
    off?.()
    connected?.()
  })

  return {
    load,
    forProvider: (id?: string) => id ? items().filter((item) => item.providerID === id) : [],
  }
}
