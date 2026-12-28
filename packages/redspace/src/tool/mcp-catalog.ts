import type { JSONSchema7 } from "@ai-sdk/provider"
import type { MessageV2 } from "@/session/message-v2"

// Request-local. No client, cached permission or dispatch handle survives a request.
type Placement = "resident" | "auto" | "deferred" | "webqa" | "pipe" | "pty"
type Entry = { id: string; fields: string; description: string; bytes: number; placement: Placement }
const costs = new WeakMap<JSONSchema7, Pick<Entry, "id" | "fields" | "bytes"> & { text: string }>()
export class McpCatalog {
  private entries = new Map<string, Entry>()
  private hidden = new Set<string>()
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

  // Preserve browsing entry points and already used tools in this session.
  select(session: string, messages: MessageV2.WithParts[], searchable: boolean) {
    this.hidden.clear()
    for (const id of this.entries.keys()) this.deferred.delete(id)
    const entries = [...this.entries.values()]
    const bytes = entries.reduce((n, e) => n + e.bytes, 0)
    if (searchable) {
      const priority = (id: string) => (/(?:^|_)(?:list|search|read|get)(?:_|$)/i.test(id) ? 1 : 0)
      const ordered = entries
        .filter((e) => e.placement === "auto")
        .sort((a, b) => priority(b.id) - priority(a.id) || (a.id < b.id ? -1 : 1))
      // Pick the stable core before applying session activations. Enabling
      // one tool never removes another or changes the threshold.
      const overflow = ordered.slice(8)
      const cold = entries.filter((e) => e.placement !== "resident" && e.placement !== "auto")
      if (overflow.reduce((n, e) => n + e.bytes, 0) >= 2048) cold.push(...overflow)
      if (!cold.length) return { hidden: this.hidden, bytes, omitted: 0 }

      const keep = new Set(this.activated)
      for (const message of messages)
        for (const part of message.parts) {
          if (part.type !== "tool" || part.sessionID !== session || part.state.status !== "completed") continue
          if (this.entries.has(part.tool)) keep.add(part.tool)
          const meta = part.state.metadata
          if (
            part.tool === "search_tools" &&
            meta?.mcp === true &&
            meta.activated === true &&
            typeof meta.enable === "string"
          )
            keep.add(meta.enable)
        }
      // Pair browser actions and the two process lifecycles independently.
      const groups = new Set<Placement>()
      for (const { id, placement } of cold) {
        this.deferred.add(id)
        if (this.requested(id)) keep.add(id)
        if (keep.has(id) && placement !== "auto" && placement !== "deferred") groups.add(placement)
      }
      for (const { id, placement } of cold) {
        if (!keep.has(id) && !groups.has(placement)) this.hidden.add(id)
      }
    }
    return {
      hidden: this.hidden,
      bytes,
      omitted: entries.reduce((n, e) => n + (this.hidden.has(e.id) ? e.bytes : 0), 0),
    }
  }

  activation(id: string) {
    if (!this.entries.has(id) || !this.allowed(id)) return
    const activated = this.hidden.has(id)
    return {
      title: "MCP discovery",
      metadata: { enable: id, activated, mcp: true },
      output: activated ? `${id} enabled for the next request in this session.` : `${id} is already visible.`,
    }
  }

  search(query: string) {
    const words = query.toLowerCase().trim().split(/\s+/).slice(0, 8)
    const browse = !words[0]
    const found = [...this.entries.values()]
      .flatMap((e) => {
        if (!this.allowed(e.id)) return []
        if (browse) return this.hidden.has(e.id) ? [{ ...e, score: 0 }] : []
        const key = e.id.toLowerCase(),
          fields = e.fields.toLowerCase(),
          description = e.description.toLowerCase()
        const scores = words.map((w) =>
          key === w ? 16 : key.includes(w) ? 5 : fields.includes(w) ? 3 : description.includes(w) ? 1 : 0,
        )
        if (scores.includes(0)) return []
        return [{ ...e, score: scores.reduce<number>((a, b) => a + b, 0) }]
      })
      .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
    const rows: string[] = []
    let left = 4096
    for (const entry of found) {
      if (rows.length >= 12) break
      const gate = this.hidden.has(entry.id) ? " [enable by exact id]" : ""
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
