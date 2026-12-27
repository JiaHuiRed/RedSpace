const slots = ["primary", "secondary", "monthly", "reserve"] as const
type Window = { usedPercent: number | string; windowMinutes: number | string; resetAt: number | string }

type Snapshot = { providerID: string; accountID?: string; capturedAt: number | string }

function quotaIndex(items: readonly Snapshot[], next: Snapshot) {
  return items.findIndex(
    (item) => item.providerID === next.providerID && (item.accountID ?? "") === (next.accountID ?? ""),
  )
}

// 同一账号改套餐时要整份替换，否则旧的次窗口会留在新套餐里。
export function mergeQuota<T extends Snapshot>(items: T[], next: T) {
  const index = quotaIndex(items, next)
  if (index < 0) return [...items, next]
  if (Number(items[index]!.capturedAt) > Number(next.capturedAt)) return items
  return items.with(index, next)
}

// 快照整份替换，因此只需记住请求开始时的对象。期间收到的事件优先；
// 旧账号可以从全量清单消失，但同一账号不能回退到更早的读数。
export function startQuotaRead<T extends Snapshot>(items: readonly T[]) {
  const before = new Set(items)
  return (data: T[], current: readonly T[]) => current.reduce((rows, item) => {
    if (!before.has(item)) return mergeQuota(rows, item)
    const index = quotaIndex(rows, item)
    return index >= 0 && Number(rows[index]!.capturedAt) < Number(item.capturedAt) ? rows.with(index, item) : rows
  }, data)
}

// primary / secondary 是槽位，套餐切换后同一槽位的周期会变。自然月没有固定分钟数。
function period(minutes: number | string) {
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return
  if (minutes % 1440 === 0) return { value: minutes / 1440, unit: "d" } as const
  if (minutes % 60 === 0) return { value: minutes / 60, unit: "h" } as const
  return { value: minutes, unit: "m" } as const
}

// 先用实报值判断边界，再按同一个十分位拆出两边，避免把微量余量显示成用尽。
export function formatQuotaPercent(used: number, part: "used" | "remaining" = "used") {
  if (used > 0 && used < 0.1) return part === "used" ? "<0.1" : ">99.9"
  if (used > 99.9 && used < 100) return part === "used" ? ">99.9" : "<0.1"
  const tenths = Math.round(used * 10)
  return String((part === "used" ? tenths : Math.max(0, 1000 - tenths)) / 10)
}

export function quotaWindows(quota: Partial<Record<(typeof slots)[number], Window>>) {
  return slots.flatMap((key) => {
    const window = quota[key]
    const used = window?.usedPercent
    if (!window || typeof used !== "number" || !Number.isFinite(used)) return []
    return [
      {
        key,
        used,
        usedText: formatQuotaPercent(used),
        remainingText: formatQuotaPercent(used, "remaining"),
        period: key === "monthly" ? undefined : period(window.windowMinutes),
        resetAt: Number(window.resetAt),
        tone: used >= 90 ? "danger" : used >= 70 ? "warning" : "info",
      } as const,
    ]
  })
}
