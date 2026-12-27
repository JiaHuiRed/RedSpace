import { createHash } from "node:crypto"
import { symbols, type OutlineItem } from "./rci-symbol"

type Entry = { revision: string; cost: number; items: OutlineItem[] }

// Paths are canonical and workspace-local. A matching mtime or byte length
// cannot prove the source is unchanged. Never reuse permissions or LSP data.
export class SymbolIndex {
  private readonly entries = new Map<string, Entry>()
  private bytes = 0

  constructor(private readonly parse = symbols, private readonly budget = 4 * 1024 * 1024) {}

  async read(file: string, text: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const revision = createHash("sha256").update(text).digest("hex")
    const prior = this.entries.get(file)
    if (prior?.revision === revision) {
      this.entries.delete(file)
      this.entries.set(file, prior)
      // withOwners sorts in place and the semantic pass can replace entries.
      return prior.items.map((item) => ({ ...item }))
    }
    const items = await this.parse(file, text)
    signal.throwIfAborted()
    if (this.entries.get(file) !== prior) return items
    if (prior) {
      this.entries.delete(file)
      this.bytes -= prior.cost
    }
    // Include the source in the budget because parser substrings may retain it.
    let cost = 192 + 2 * (text.length + file.length)
    for (const item of items) cost += 192 + 2 * (item.name.length + (item.owner?.length ?? 0))
    if (cost > this.budget) return items
    for (const [key, entry] of this.entries) {
      if (this.entries.size < 128 && this.bytes + cost <= this.budget) break
      this.entries.delete(key)
      this.bytes -= entry.cost
    }
    this.entries.set(file, { revision, cost, items: items.map((item) => ({ ...item })) })
    this.bytes += cost
    return items
  }
}
