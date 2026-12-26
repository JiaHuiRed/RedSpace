import { Database } from "bun:sqlite"
import { homedir } from "os"
import { join } from "path"

// 只读分析；可用 REDCODE_DB 指向其它库，REDCODE_REDACT_TITLES=0 显示完整会话标题（默认脱敏）
const dbPath = process.env.REDCODE_DB ?? join(homedir(), ".redcode", "data", "redcode.db")
const redact = process.env.REDCODE_REDACT_TITLES !== "0"
const db = new Database(dbPath, { readonly: true })
const N = 150
// 锁定样本上限可复现论文快照；不设则取当前最近 N 个 session
const maxCreated = process.env.REDCODE_MAX_CREATED ? Number(process.env.REDCODE_MAX_CREATED) : undefined
const where = maxCreated !== undefined ? `WHERE time_created <= ${maxCreated}` : ""
const sessions = db.query(`SELECT * FROM session ${where} ORDER BY time_created DESC LIMIT ${N}`).all() as any[]
const ids = sessions.map((s) => s.id)
const ph = ids.map(() => "?").join(",")
const rows = db
  .query(
    `SELECT session_id, message_id, time_created, data FROM part
     WHERE session_id IN (${ph}) AND json_extract(data,'$.type') IN ('compaction','step-finish')
     ORDER BY session_id, time_created, id`,
  )
  .all(...ids) as any[]
db.close()

const bySession = new Map<string, { steps: any[]; compactions: any[] }>()
for (const s of sessions) bySession.set(s.id, { steps: [], compactions: [] })
for (const r of rows) {
  const d = JSON.parse(r.data)
  const bucket = bySession.get(r.session_id)
  if (!bucket) continue
  if (d.type === "compaction") {
    bucket.compactions.push({
      t: r.time_created,
      message_id: r.message_id,
      before: d.tokens_before ?? null,
      after: d.tokens_after ?? null,
      auto: !!d.auto,
      native: !!d.native,
      overflow: !!d.overflow,
      duration_ms: d.duration_ms ?? null,
    })
  } else if (d.type === "step-finish" && d.tokens) {
    bucket.steps.push({
      t: r.time_created,
      message_id: r.message_id,
      total: d.tokens.total ?? 0,
      context: d.tokens.context ?? 0,
      input: d.tokens.input ?? 0,
      output: d.tokens.output ?? 0,
      reasoning: d.tokens.reasoning ?? 0,
      cacheRead: d.tokens.cache?.read ?? 0,
      cacheWrite: d.tokens.cache?.write ?? 0,
      cost: d.cost ?? 0,
    })
  }
}

const sum = (arr: number[]) => arr.reduce((a, b) => a + b, 0)
const quantile = (vals: number[], q: number) => {
  if (!vals.length) return null
  const s = [...vals].sort((a, b) => a - b)
  const idx = (s.length - 1) * q
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (idx - lo)
}
const stats = (vals: number[]) => {
  if (!vals.length) return null
  return {
    n: vals.length,
    mean: sum(vals) / vals.length,
    p10: quantile(vals, 0.1),
    p25: quantile(vals, 0.25),
    median: quantile(vals, 0.5),
    p75: quantile(vals, 0.75),
    p90: quantile(vals, 0.9),
    min: Math.min(...vals),
    max: Math.max(...vals),
  }
}
const fmt = (n: number | null | undefined, unit = "") =>
  n == null ? "-" : (Math.round(n / 1000) / 1000).toFixed(3) + unit
const k = (n: number | null | undefined) => (n == null ? "-" : (n / 1000).toFixed(1) + "k")
const m = (n: number | null | undefined) => (n == null ? "-" : (n / 1_000_000).toFixed(2) + "M")

const records = sessions.map((s, i) => {
  const b = bySession.get(s.id)!
  const steps = b.steps.sort((a, b) => a.t - b.t)
  const comps = b.compactions.sort((a, b) => a.t - b.t)
  const total = sum(steps.map((x) => x.total))
  const tableTotal =
    s.tokens_input + s.tokens_output + s.tokens_reasoning + s.tokens_cache_read + s.tokens_cache_write
  const firstBefore = comps[0]?.before ?? null
  const firstTotalBefore = comps.length
    ? sum(steps.filter((x) => x.t < comps[0].t).map((x) => x.total))
    : null
  const gaps: number[] = []
  const beforeDeltas: number[] = []
  for (let j = 1; j < comps.length; j++) {
    gaps.push(sum(steps.filter((x) => x.t >= comps[j - 1].t && x.t < comps[j].t).map((x) => x.total)))
    if (comps[j].before != null && comps[j - 1].after != null) {
      beforeDeltas.push(comps[j].before! - comps[j - 1].after!)
    }
  }
  return {
    idx: i + 1,
    id: s.id,
    title: s.title,
    main: s.parent_id == null,
    agent: s.agent,
    created: s.time_created,
    updated: s.time_updated,
    steps: steps.length,
    comps,
    total,
    tableTotal,
    firstBefore,
    firstTotalBefore,
    gaps,
    beforeDeltas,
    peakContext: Math.max(0, ...steps.map((x) => x.context), ...comps.map((c) => c.before ?? 0)),
    cacheRead: sum(steps.map((x) => x.cacheRead)),
    missInput: sum(steps.map((x) => x.input)),
    output: sum(steps.map((x) => x.output)),
    reasoning: sum(steps.map((x) => x.reasoning)),
    cost: sum(steps.map((x) => x.cost)),
  }
})

console.log(`样本上限: ${maxCreated ?? "未锁定"}`)
console.log(`时间范围: ${new Date(Math.min(...records.map((r) => r.created))).toLocaleString("zh-CN")} ~ ${new Date(Math.max(...records.map((r) => r.created))).toLocaleString("zh-CN")}`)
console.log(`最近 ${N} 个 session: 主会话 ${records.filter((r) => r.main).length}, 子代理 ${records.filter((r) => !r.main).length}`)
console.log(`step-finish 明细行: ${rows.filter((r) => JSON.parse(r.data).type === "step-finish").length}, compaction 事件: ${rows.filter((r) => JSON.parse(r.data).type === "compaction").length}`)
console.log("")
console.log("=== 逐会话明细（按创建时间倒序）===")
console.log("#  | 主/子 | steps | comp | 首次压缩前累计total | 首次压缩tokens_before | 会话累计total | 表合计 | 峰值上下文")
for (const r of records) {
  const diff = r.total - r.tableTotal
  console.log(
    `${String(r.idx).padStart(2)} | ${r.main ? "主" : "子"}    | ${String(r.steps).padStart(5)} | ${String(r.comps.length).padStart(4)} | ${k(r.firstTotalBefore).padStart(19)} | ${k(r.firstBefore).padStart(21)} | ${m(r.total).padStart(13)} | ${m(r.tableTotal).padStart(7)} | ${k(r.peakContext).padStart(10)} | diff=${diff} | ${redact ? r.id : r.title.slice(0, 36)}`,
  )
}

const report = (label: string, set: typeof records) => {
  const withComp = set.filter((r) => r.comps.length > 0)
  const allComps = set.flatMap((r) => r.comps)
  const firstBefore = withComp.map((r) => r.firstBefore).filter((x): x is number => x != null)
  const firstTotalBefore = withComp.map((r) => r.firstTotalBefore).filter((x): x is number => x != null)
  const gaps = set.flatMap((r) => r.gaps)
  const beforeDeltas = set.flatMap((r) => r.beforeDeltas)
  const allBefore = allComps.map((c) => c.before).filter((x): x is number => x != null)
  const allAfter = allComps.map((c) => c.after).filter((x): x is number => x != null)
  const totals = set.map((r) => r.total)
  const peak = set.map((r) => r.peakContext)
  console.log("")
  console.log(`=== ${label} (n=${set.length}) ===`)
  console.log(`有压缩会话: ${withComp.length}/${set.length}, 压缩事件: ${allComps.length} (auto ${allComps.filter((c) => c.auto).length}, native ${allComps.filter((c) => c.native).length}, overflow ${allComps.filter((c) => c.overflow).length})`)
  const show = (name: string, s: ReturnType<typeof stats>, unit = "M") => {
    if (!s) return console.log(`  ${name}: (无样本)`)
    const f = unit === "M" ? m : k
    console.log(
      `  ${name}: n=${s.n} 均值=${f(s.mean)} 中位=${f(s.median)} p10=${f(s.p10)} p25=${f(s.p25)} p75=${f(s.p75)} p90=${f(s.p90)} min=${f(s.min)} max=${f(s.max)}`,
    )
  }
  show("首次压缩前累计 total token", stats(firstTotalBefore))
  show("首次压缩 tokens_before(窗口上下文)", stats(firstBefore), "k")
  show("每次压缩触发 tokens_before(窗口上下文)", stats(allBefore), "k")
  show("压缩后 tokens_after(窗口上下文)", stats(allAfter), "k")
  show("相邻压缩间隔累计 total token", stats(gaps))
  show("相邻压缩 tokens_before 增量(from after)", stats(beforeDeltas), "k")
  show("会话累计 total token", stats(totals))
  show("会话峰值上下文 token", stats(peak), "k")
  const cacheRead = sum(set.map((r) => r.cacheRead))
  const totalAll = sum(totals)
  console.log(`  合计 total=${totalAll.toLocaleString()} (${m(totalAll)}), 其中 cache.read=${m(cacheRead)} (${((cacheRead / totalAll) * 100).toFixed(1)}%), 总输出+推理=${m(sum(set.map((r) => r.output + r.reasoning)))}`)
  const buckets = [
    ["<100k", (v: number) => v < 100_000],
    ["100k-500k", (v: number) => v >= 100_000 && v < 500_000],
    ["500k-1M", (v: number) => v >= 500_000 && v < 1_000_000],
    ["1M-5M", (v: number) => v >= 1_000_000 && v < 5_000_000],
    ["5M-10M", (v: number) => v >= 5_000_000 && v < 10_000_000],
    ["10M-50M", (v: number) => v >= 10_000_000 && v < 50_000_000],
    [">=50M", (v: number) => v >= 50_000_000],
  ] as const
  console.log("  分档: " + buckets.map(([name, fn]) => `${name}=${totals.filter(fn).length}`).join("  "))
  const compCount = new Map<number, number>()
  for (const r of set) compCount.set(r.comps.length, (compCount.get(r.comps.length) ?? 0) + 1)
  console.log("  压缩次数分布: " + [...compCount.entries()].sort((a, b) => a[0] - b[0]).map(([c, n]) => `${c}次=${n}会话`).join("  "))
}

report(`全部最近${N}`, records)
report("仅主会话(parent_id NULL)", records.filter((r) => r.main))
report("仅子代理", records.filter((r) => !r.main))

const mainSet = records.filter((r) => r.main)
const withComp = mainSet.filter((r) => r.comps.length > 0)
console.log("")
console.log("=== 补充口径（主会话）===")
for (const r of withComp) {
  const beforeSteps = bySession.get(r.id)!.steps.filter((x) => x.t < r.comps[0].t)
  const miss = sum(beforeSteps.map((x) => x.input))
  const out = sum(beforeSteps.map((x) => x.output + x.reasoning))
  const cr = sum(beforeSteps.map((x) => x.cacheRead))
  console.log(
    `首次压缩前 #${r.idx} ${redact ? r.id : r.title.slice(0,24)}: 累计total=${m(r.firstTotalBefore)} = cache.read ${m(cr)} + miss.input ${k(miss)} + out/reason ${k(out)}; tokens_before=${k(r.firstBefore)} -> after=${k(r.comps[0].after)}; 次数=${r.comps.length}; 总累计=${m(r.total)}`,
  )
}
const reductions = mainSet.flatMap((r) => r.comps.filter((c) => c.before != null && c.after != null).map((c) => c.before! - c.after!))
console.log(`每次压缩上下文净减少: ${stats(reductions) ? `${k(stats(reductions)!.mean)} (中位 ${k(stats(reductions)!.median)}, min ${k(stats(reductions)!.min)}, max ${k(stats(reductions)!.max)})` : "-"}`)
console.log(`首次压缩前累计total / 压缩次数: ${m(sum(withComp.map((r) => r.total)) / sum(withComp.map((r) => r.comps.length)))} (有压缩会话总累计 ${m(sum(withComp.map((r) => r.total)))} / ${sum(withComp.map((r) => r.comps.length))} 次)`)

const fresh = mainSet.map((r) => r.missInput + r.output + r.reasoning)
const sFresh = stats(fresh)
console.log(`主会话「非缓存新增 token」(miss.input+output+reasoning): 均值=${k(sFresh!.mean)} 中位=${k(sFresh!.median)} p25=${k(sFresh!.p25)} p75=${k(sFresh!.p75)} p90=${k(sFresh!.p90)} min=${k(sFresh!.min)} max=${k(sFresh!.max)}`)
console.log("  分档: " + [["<100k", (v: number) => v < 100_000], ["100k-500k", (v: number) => v >= 100_000 && v < 500_000], ["500k-1M", (v: number) => v >= 500_000 && v < 1_000_000], ["1M-3M", (v: number) => v >= 1_000_000 && v < 3_000_000], [">=3M", (v: number) => v >= 3_000_000]].map(([name, fn]: any) => `${name}=${fresh.filter(fn).length}`).join("  "))
const firstFresh = withComp.map((r) => {
  const beforeSteps = bySession.get(r.id)!.steps.filter((x) => x.t < r.comps[0].t)
  return sum(beforeSteps.map((x) => x.input + x.output + x.reasoning))
})
const sFirstFresh = stats(firstFresh)
console.log(`首次压缩前「非缓存新增 token」: 均值=${k(sFirstFresh!.mean)} 中位=${k(sFirstFresh!.median)} p25=${k(sFirstFresh!.p25)} p75=${k(sFirstFresh!.p75)} min=${k(sFirstFresh!.min)} max=${k(sFirstFresh!.max)}`)
