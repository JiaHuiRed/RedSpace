/**
 * 美元→人民币折算汇率的**唯一**来源。
 *
 * 260904 cc 此前这个常量有四份逐字相同的拷贝，两份在 GUI（`app/components/session/session-context-format.ts`、
 * `app/pages/home-stats.tsx`）、两份在 TUI（`tui/feature-plugins/home/footer.tsx`、
 * `tui/feature-plugins/sidebar/context.tsx`），全靠注释互相提醒「四处必须同步改」。
 * 改过两轮（260731 6.76→6.75、260827 6.75→6.72）都是手工同步四处，漏一处就会出现
 * 同一笔花费在首页和侧栏显示不同金额，而且不会有任何东西报错。
 *
 * **改汇率只改这里一处。** app 与 opencode 都依赖 `@redcode-ai/core`，两边直接 import。
 *
 * 项目看板优先采用记账当时的币种，旧数据的缺口才按目录折算。
 */
export const USD_TO_CNY = 6.72

type ModelCharge = {
  providerID: string
  modelID: string
  cost?: number
  costBuckets?: { cny: number; usd: number }
}

// 同一个 provider/model 可能跨币种计价。缺少原始分桶的旧金额才查目录，
// 目录也没有时不猜币种，避免返回一个仅覆盖部分历史的总价。
export function projectCostCNY(
  rows: readonly ModelCharge[],
  expected: number,
  lookup: (providerID: string, modelID: string) => string | undefined,
) {
  if (!Number.isFinite(expected)) return
  let raw = 0
  let total = 0
  for (const row of rows) {
    if (row.cost === undefined || !Number.isFinite(row.cost)) return
    raw += row.cost
    const cny = row.costBuckets?.cny ?? 0
    const usd = row.costBuckets?.usd ?? 0
    total += cny + usd * USD_TO_CNY
    const legacy = row.cost - (cny + usd)
    if (Math.abs(legacy) <= Math.max(1, row.cost) * 1e-9) continue
    if (legacy < 0) return
    const currency = lookup(row.providerID, row.modelID)
    if (currency !== "USD" && currency !== "CNY") return
    total += currency === "CNY" ? legacy : legacy * USD_TO_CNY
  }
  if (!Number.isFinite(total) || Math.abs(expected - raw) > Math.max(1, expected) * 1e-9) return
  return total
}
