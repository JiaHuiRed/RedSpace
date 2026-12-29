import type { JSONSchema7 } from "@ai-sdk/provider"
import type { MessageV2 } from "@/session/message-v2"

// Alternative vocabulary is used at lookup time only. It never changes tool IDs or placement.
const subjects: [RegExp, RegExp][] = [
  [/提醒|闹钟|周报|remind/i, /^reminder$/],
  [/回忆|原话|聊天记录|上次|历史对话/, /^session_query$/],
  [/日记|偏好|记忆|档案/, /^companion_(memory|profile)$/],
  [/巡视|查岗|工作区进度/, /^workspace_visit$/],
  [/卡顿|电脑|进程|性能|内存|cpu|磁盘|诊断/i, /^(env|computer_sample)$/],
  [/文件整理|查找文件|重名|重复文件|清理目录/, /^(glob|file_inventory|grep)$|fff/],
  [/公告|联网|网页|核实|检索网站/, /web_?(fetch|search)|webqa/],
  [/文档|表格|工作簿|幻灯|演示|述职|讲稿|财务|对账|核账|投影|批注|办公|pptx?|docx?|xlsx?|excel|word|powerpoint|pdf/i, /markitdown|office|spreadsheet|xlsx|pptx|docx|^read$|^skill$/],
  [/录屏|录音|视频|音频|片段/, /^read$|media/],
  [/配图|图片|改图|画图/, /^image$/],
]

export function taskMatch(query: string, id: string) {
  return subjects.some(([topic, candidate]) => topic.test(query) && candidate.test(id.toLowerCase()))
}

// Request-local. No client, cached permission or dispatch handle survives a request.
type Placement = "resident" | "auto" | "deferred" | "webqa" | "pipe" | "pty"
type Entry = { id: string; fields: string; description: string; bytes: number; placement: Placement }
const costs = new WeakMap<JSONSchema7, Pick<Entry, "id" | "fields" | "bytes"> & { text: string }>()
export class McpCatalog {
  private entries = new Map<string, Entry>()
  // Definitions are local to this request. Only the requested family travels
  // in the discovery result, never in the compatibility endpoint's tool list.
  readonly definitions = new Map<string, { description: string; parameters: JSONSchema7 }>()
  private families = new Map<string, string[]>()
  // The same eligible IDs drive discovery and the request's tool list.
  builtins?: Set<string>
  readonly deferred = new Set<string>()
  readonly activated = new Set<string>()
  modelTools?: Record<string, boolean>
  constructor(
    readonly allowed: (id: string) => boolean,
    readonly home = false,
    readonly requested: (id: string) => boolean = () => false,
  ) {}

  defer(ids: string[]) {
    const family = ids.filter((id) => !this.requested(id) && !this.modelTools?.[id])
    const loaded = family.some((id) => this.activated.has(id))
    for (const id of family) {
      this.deferred.add(id)
      this.families.set(id, family)
      if (loaded) this.activated.add(id)
    }
  }

  // Include eligible names even after activation. A different question or a
  // completed call must not rewrite the discovery tool's description.
  hint() {
    // List built-ins first. The process entry points load the rest of their family.
    const ids = [...this.deferred].sort((a, b) =>
      Number(this.entries.has(a)) - Number(this.entries.has(b)) || (a < b ? -1 : a > b ? 1 : 0),
    )
    const names: string[] = []
    let left = 512
    for (const id of ids) {
      const placement = this.entries.get(id)?.placement
      if (placement === "pipe" && !id.endsWith("_start_process")) continue
      if (placement === "pty" && !id.endsWith("_pty_spawn")) continue
      const size = Buffer.byteLength(id) + 2
      if (size > left) continue
      left -= size
      names.push(id)
    }
    const more = names.length < ids.length ? " Search for more by keyword." : ""
    return names.length ? " On demand: " + names.join(", ") + "." + more : more
  }

  get size() {
    return this.entries.size
  }

  private placement(id: string, server?: string, browser?: boolean): Placement {
    if (this.modelTools?.[id] || server === "web-search") return "resident"
    if (browser) return this.home ? "webqa" : "resident"
    if (server === "mcp-process-mgmt") return /(?:^|_)pty_/.test(id) ? "pty" : "pipe"
    if (server === "su-prememory" || server === "markitdown" || (this.home && server === "fff")) return "deferred"
    return "auto"
  }

  add(id: string, description: string, schema: JSONSchema7, source?: { server?: string; browser?: boolean }) {
    if (!this.allowed(id)) return
    const previous = Object.isFrozen(schema) ? costs.get(schema) : undefined
    const metric = previous?.id === id && previous.text === description ? previous : {
      id,
      text: description,
      fields: Object.keys(schema.properties ?? {}).join(" ").slice(0, 1024),
      bytes: Buffer.byteLength(JSON.stringify({ id, description, schema })),
    }
    if (Object.isFrozen(schema) && metric !== previous) costs.set(schema, metric)
    this.entries.set(id, {
      id,
      description: description.slice(0, 2048),
      fields: metric.fields,
      bytes: metric.bytes,
      placement: this.placement(id, source?.server, source?.browser),
    })
  }

  select(session: string, messages: MessageV2.WithParts[], searchable: boolean) {
    const hidden = new Set<string>()
    const entries = [...this.entries.values()]
    const bytes = entries.reduce((n, e) => n + e.bytes, 0)
    for (const id of this.entries.keys()) {
      this.deferred.delete(id)
      this.families.delete(id)
    }
    if (searchable) {
      const priority = (id: string) => (/(?:^|_)(?:list|search|read|get)(?:_|$)/i.test(id) ? 1 : 0)
      const overflow = entries
        .filter((e) => e.placement === "auto")
        .sort((a, b) => priority(b.id) - priority(a.id) || (a.id < b.id ? -1 : 1))
        .slice(8)
      const cold = entries.filter((e) => e.placement !== "resident" && e.placement !== "auto")
      if (overflow.reduce((n, e) => n + e.bytes, 0) >= 2048) cold.push(...overflow)
      if (!cold.length) return { hidden, bytes, omitted: 0 }

      // Recover older sessions, including calls made before the bridge existed.
      for (const message of messages)
        for (const part of message.parts) {
          if (part.type !== "tool" || part.sessionID !== session || part.state.status !== "completed") continue
          if (this.entries.has(part.tool)) this.activated.add(part.tool)
          const meta = part.state.metadata
          if (part.tool === "search_tools" && meta?.mcp === true && meta.activated === true && typeof meta.enable === "string")
            this.activated.add(meta.enable)
        }
      const groups = new Map<Placement, string[]>()
      for (const { id, placement } of cold) {
        if (placement === "auto" || placement === "deferred") this.defer([id])
        else {
          const group = groups.get(placement) ?? []
          group.push(id)
          groups.set(placement, group)
        }
      }
      for (const group of groups.values()) this.defer(group.sort())
      for (const { id } of cold) if (this.deferred.has(id)) hidden.add(id)
    }
    return {
      hidden,
      bytes,
      omitted: entries.reduce((n, e) => n + (hidden.has(e.id) ? e.bytes : 0), 0),
    }
  }

  activation(id: string, offset = 0) {
    const mcp = this.entries.has(id)
    const family = this.deferred.has(id) ? this.families.get(id) : undefined
    if ((!mcp && !family) || !this.allowed(id)) return
    const metadata = { enable: id, activated: !!family, ...(mcp && { mcp: true }) }
    if (!family) return { title: "Tool discovery", metadata, output: `${id} is already visible.` }
    const entries = [id, ...family.filter((name) => name !== id)].flatMap((name) => {
      const definition = this.definitions.get(name)
      return definition && this.allowed(name) ? [{ name, ...definition }] : []
    })
    const body = JSON.stringify(entries)
    // Use the supplied offset verbatim. Leave surrogate pairs intact at the page boundary.
    let end = Math.min(body.length, offset + 8192)
    if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1])) end--
    const more = end < body.length ? `\nContinue with search_tools(${JSON.stringify({ enable: id, offset: end })}).` : ""
    return {
      title: `Loaded ${id}`,
      metadata,
      output: `Use call_tool with name and arguments.\n${body.slice(offset, end)}${more}`,
    }
  }

  search(query: string) {
    const words = query.toLowerCase().trim().split(/\s+/).slice(0, 8)
    const browse = !words[0]
    const found = [...this.entries.values()]
      .flatMap((e) => {
        if (!this.allowed(e.id)) return []
        if (browse) return this.deferred.has(e.id) ? [{ ...e, score: 0 }] : []
        const key = e.id.toLowerCase(),
          fields = e.fields.toLowerCase(),
          description = e.description.toLowerCase()
        const scores = words.map((w) =>
          key === w ? 16 : key.includes(w) ? 5 : fields.includes(w) ? 3 : description.includes(w) ? 1 : 0,
        )
        if (scores.includes(0)) return taskMatch(query, e.id) ? [{ ...e, score: 1 }] : []
        return [{ ...e, score: scores.reduce<number>((a, b) => a + b, 0) }]
      })
      .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
    const rows: string[] = []
    let left = 4096
    for (const entry of found) {
      if (rows.length >= 12) break
      const gate = this.deferred.has(entry.id) ? " [enable by exact id]" : ""
      const row = `MCP ${entry.id}${gate} (${entry.fields.slice(0, 160)}): ${entry.description.replace(/\s+/g, " ").slice(0, 120)}`
      const cost = Buffer.byteLength(row) + 1
      if (cost > left) continue
      left -= cost
      rows.push(row)
    }
    return rows
  }
}

// Only project a successful, saved, single JSON page. No schema, cursor or
// attachment is inferred from an arbitrary result. Preserve the normal fallback.
export function pagePreview(text: string, file: string) {
  if (!file || text.length > 2 * 1024 * 1024 || !/^\s*[\[{]/.test(text)) return
  let page: unknown
  // JSON.parse would round large numeric identifiers or pagination tokens.
  if (/(?:^|[:,[\s])-?\d{16,}(?=\s*[,}\]])/.test(text)) return
  try {
    page = JSON.parse(text)
  } catch {
    return
  }
  if (!page || typeof page !== "object") return
  const record = page as Record<string, unknown>
  if (!Array.isArray(page) && ("error" in record || "errors" in record || record.success === false)) return
  const keys = Array.isArray(page) ? [] : Object.keys(record)
  const key = keys.find((k) => ["items", "results", "data", "rows"].includes(k) && Array.isArray(record[k]))
  const rows = Array.isArray(page) ? page : key ? record[key] : undefined
  if (!Array.isArray(rows) || rows.length < 20) return
  const meta: Record<string, unknown> = Object.create(null)
  for (const k of keys) {
    if (k === key) continue
    if (
      ![
        "cursor",
        "nextCursor",
        "next_cursor",
        "next",
        "total",
        "hasMore",
        "has_more",
        "count",
        "page",
        "success",
      ].includes(k)
    )
      return
    if (record[k] !== null && typeof record[k] === "object") return
    meta[k] = record[k]
  }
  const suffix = `\nFull JSON: ${JSON.stringify(file)}`
  const sample: unknown[] = []
  let output = ""
  for (const row of rows.slice(0, 5)) {
    sample.push(row)
    let next: string
    try {
      next = JSON.stringify({ collection: key ?? "$", rows: rows.length, meta, sample })
    } catch {
      return
    }
    const candidate = `Partial JSON page, first ${sample.length}/${rows.length} rows:\n${next}${suffix}`
    if (Buffer.byteLength(candidate) > 4096) break
    output = candidate
  }
  return output || undefined
}
