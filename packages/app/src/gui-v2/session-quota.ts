import type { OpencodeClient, ProviderQuota } from "@redcode-ai/sdk/v2/client"
import { createSignal, onCleanup } from "solid-js"
import type { SessionFeed } from "./session-feed"

type QuotaFeed = Pick<SessionFeed, "subscribe" | "subscribeConnected">
export type SessionQuota = ReturnType<typeof createSessionQuota>

function merge(items: readonly ProviderQuota[], next: ProviderQuota): readonly ProviderQuota[] {
  const index = items.findIndex(
    (item) => item.providerID === next.providerID && (item.accountID ?? "") === (next.accountID ?? ""),
  )
  if (index < 0) return [...items, next]
  if (Number(items[index]!.capturedAt) > Number(next.capturedAt)) return items
  return items.with(index, next)
}

/** 每个阅读器共用一份快照。切换模型只改变筛选条件，不发请求，也不另开事件流。 */
export function createSessionQuota(client: OpencodeClient, directory: string, feed?: QuotaFeed) {
  const [items, setItems] = createSignal<readonly ProviderQuota[]>([])
  const controller = new AbortController()
  let lastRead = -Infinity
  let pending: readonly ProviderQuota[] | undefined

  async function load(maxAgeMs: number) {
    if (pending || controller.signal.aborted || Date.now() - lastRead < maxAgeMs) return
    lastRead = Date.now()
    pending = []
    try {
      const { data } = await client.provider.quota({ directory }, { signal: controller.signal, throwOnError: false })
      if (controller.signal.aborted || !Array.isArray(data)) return
      // 全量读取替换已移除的账号，但不能抹掉请求期间刚收到的首份额度或更新。
      setItems(pending.reduce<readonly ProviderQuota[]>(merge, data))
    } catch {
      // 离线时保留上一份真实快照。
    } finally {
      pending = undefined
    }
  }

  const off = feed?.subscribe((event) => {
    if (event.type !== "provider.quota.updated") return
    const next = event.properties
    if (pending) pending = merge(pending, next)
    setItems((current) => merge(current, next))
  })
  const connected = feed?.subscribeConnected?.(() => void load(0))
  onCleanup(() => {
    controller.abort()
    off?.()
    connected?.()
  })

  return {
    load,
    forProvider: (id?: string) => id ? items().filter((item) => item.providerID === id) : [],
  }
}
