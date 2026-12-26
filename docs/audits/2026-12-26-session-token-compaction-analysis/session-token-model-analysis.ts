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

const sum = (a: number[]) => a.reduce((x, y) => x + y, 0)
const q = (vals: number[], p: number) => {
  if (!vals.length) return null
  const s = [...vals].sort((a, b) => a - b)
  const idx = (s.length - 1) * p
  const lo = Math.floor(idx), hi = Math.ceil(idx)
  return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (idx - lo)
}
const med = (a: number[]) => q(a, 0.5)
const k = (v: number | null) => (v == null ? "-" : (v / 1000).toFixed(1) + "k")
const M = (v: number | null) => (v == null ? "-" : (v / 1e6).toFixed(2) + "M")

const bySession = new Map<string, { steps: any[]; comps: any[] }>()
for (const s of sessions) bySession.set(s.id, { steps: [], comps: [] })
for (const r of rows) {
  const d = JSON.parse(r.data)
  const b = bySession.get(r.session_id)
  if (!b) continue
  if (d.type === "compaction") b.comps.push({ t: r.time_created, before: d.tokens_before, after: d.tokens_after, auto: !!d.auto, duration_ms: d.duration_ms })
  else if (d.type === "step-finish" && d.tokens) b.steps.push({ t: r.time_created, ...d.tokens, cost: d.cost ?? 0 })
}

const recs = sessions.map((s) => {
  const b = bySession.get(s.id)!
  let model = "unknown"
  try { const m = JSON.parse(s.model); model = `${m.providerID}/${m.id}` } catch {}
  const steps = b.steps.sort((a, b) => a.t - b.t)
  const comps = b.comps.sort((a, b) => a.t - b.t)
  const total = sum(steps.map((x) => x.total))
  const fresh = sum(steps.map((x) => x.input + x.output + x.reasoning))
  const cacheRead = sum(steps.map((x) => x.cache?.read ?? 0))
  return {
    id: s.id, title: s.title, model, main: s.parent_id == null, agent: s.agent,
    created: s.time_created, durationMin: (s.time_updated - s.time_created) / 60000,
    steps, comps, total, fresh, cacheRead,
    output: sum(steps.map((x) => x.output)), reasoning: sum(steps.map((x) => x.reasoning)),
    peak: Math.max(0, ...steps.map((x) => x.context ?? 0), ...comps.map((c) => c.before ?? 0)),
    firstBefore: comps[0]?.before ?? null,
    firstTotalBefore: comps.length ? sum(steps.filter((x) => x.t < comps[0].t).map((x) => x.total)) : null,
    cost: sum(steps.map((x) => x.cost)),
    costCny: s.cost_cny, costUsd: s.cost_usd,
  }
})

const groups = new Map<string, typeof recs>()
for (const r of recs) {
  if (!groups.has(r.model)) groups.set(r.model, [])
  groups.get(r.model)!.push(r)
}

console.log(`模型分组统计（最近 ${N} 个 session，共 ${groups.size} 个 provider/model 组合，样本上限 ${maxCreated ?? "未锁定"}）`)
console.log("模型 | 会话(主/子) | 压缩会话/次数(auto) | 会话total中位/均值 | 新消耗中位 | cache占比 | 步数中位 | 时长中位(min) | 峰值上下文中位/p90 | 首次压缩前total中位 | 首次tokens_before中位")
for (const [model, g] of [...groups.entries()].sort((a, b) => b[1].length - a[1].length)) {
  const main = g.filter((r) => r.main)
  const comps = g.flatMap((r) => r.comps)
  const withComp = g.filter((r) => r.comps.length)
  const totals = main.map((r) => r.total)
  const cr = sum(g.map((r) => r.cacheRead))
  const tt = sum(g.map((r) => r.total))
  const fBefore = withComp.map((r) => r.firstBefore).filter((x): x is number => x != null)
  console.log(
    `${model.padEnd(36)} | ${String(g.length).padStart(3)}(${main.length}/${g.length - main.length}) | ${String(withComp.length).padStart(2)}/${String(comps.length).padStart(2)}(${comps.filter((c) => c.auto).length}) | ${M(med(totals)).padStart(7)}/${M(totals.length ? sum(totals) / totals.length : null).padStart(7)} | ${k(med(main.map((r) => r.fresh))).padStart(8)} | ${tt ? ((cr / tt) * 100).toFixed(1) : "-"}% | ${String(Math.round(med(g.map((r) => r.steps.length)) ?? 0)).padStart(4)} | ${String(Math.round(med(main.map((r) => r.durationMin)) ?? 0)).padStart(5)} | ${k(med(g.map((r) => r.peak))).padStart(8)}/${k(q(g.map((r) => r.peak), 0.9)).padStart(8)} | ${M(med(withComp.map((r) => r.firstTotalBefore).filter((x): x is number => x != null))).padStart(7)} | ${k(med(fBefore)).padStart(8)}`,
  )
}

console.log("")
console.log("=== 主会话按模型分档（累计 API total）===")
for (const [model, g] of [...groups.entries()].sort((a, b) => b[1].length - a[1].length)) {
  const totals = g.filter((r) => r.main).map((r) => r.total)
  if (!totals.length) continue
  const buckets = [["<1M", (v: number) => v < 1e6], ["1-5M", (v: number) => v >= 1e6 && v < 5e6], ["5-10M", (v: number) => v >= 5e6 && v < 10e6], ["10-50M", (v: number) => v >= 10e6 && v < 50e6], [">=50M", (v: number) => v >= 50e6]] as const
  console.log(`${model.padEnd(36)} n=${String(totals.length).padStart(3)} ` + buckets.map(([name, fn]) => `${name}=${totals.filter(fn).length}`).join(" "))
}

const allComps = recs.flatMap((r) => r.comps.map((c) => ({ ...c, model: r.model, title: r.title, id: r.id })))
const durs = allComps.map((c) => c.duration_ms).filter((x): x is number => x != null)
console.log("")
console.log(`=== 压缩耗时 duration_ms (n=${durs.length}) ===`)
console.log(`均值=${(sum(durs) / durs.length / 1000).toFixed(1)}s 中位=${(med(durs)! / 1000).toFixed(1)}s p90=${(q(durs, 0.9)! / 1000).toFixed(1)}s min=${(Math.min(...durs) / 1000).toFixed(1)}s max=${(Math.max(...durs) / 1000).toFixed(1)}s`)
console.log("=== 按模型的 tokens_before（全部 33 次）===")
const cm = new Map<string, number[]>()
for (const c of allComps) {
  if (c.before == null) continue
  if (!cm.has(c.model)) cm.set(c.model, [])
  cm.get(c.model)!.push(c.before)
}
for (const [m, v] of [...cm.entries()].sort((a, b) => b[1].length - a[1].length)) {
  console.log(`${m.padEnd(36)} n=${String(v.length).padStart(2)} 中位=${k(med(v))} p25=${k(q(v, 0.25))} p75=${k(q(v, 0.75))} min=${k(Math.min(...v))} max=${k(Math.max(...v))}`)
}
console.log("")
console.log("=== 多次压缩会话 (>=2) ===")
for (const r of recs.filter((r) => r.comps.length >= 2)) {
  console.log(`#${redact ? r.id : r.title.slice(0, 30)} | ${r.model} | ${r.comps.length}次 | total=${M(r.total)} | before=${r.comps.map((c) => k(c.before)).join("->")} | after=${r.comps.map((c) => k(c.after)).join("->")}`)
}
console.log("")
console.log("=== tokens_before 异常离群 (>500k) ===")
for (const c of allComps.filter((c) => (c.before ?? 0) > 500_000)) {
  console.log(`${c.model} | ${redact ? c.id : c.title.slice(0, 40)} | before=${k(c.before)} after=${k(c.after)} auto=${c.auto}`)
}
