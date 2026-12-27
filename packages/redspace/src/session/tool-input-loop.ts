// Tool payloads legitimately compress extremely well. Only stop an uninterrupted
// short cycle (at least 32 copies), not recurring substrings among changing rows.
const WINDOW = 8192
const STRIDE = 2048
const MAX_PERIOD = 256

function cyclic(text: string) {
  // Repeated complete lines, table cells and template markup are common in
  // patches and generated fixtures. Prefer missing these to stopping a write.
  if (/[|\r\n<>{}]/.test(text) || text.includes("\\n") || text.includes("\\r")) return false
  const prefix = text.slice(0, MAX_PERIOD)
  const period = text.indexOf(prefix, 1)
  return period > 0 && period <= MAX_PERIOD && text.startsWith(text.slice(period), 0)
}

export class ToolInputLoop {
  private tail = ""
  length = 0

  feed(delta: string) {
    for (let offset = 0; offset < delta.length; ) {
      const take = Math.min(WINDOW - this.tail.length, delta.length - offset)
      this.tail += delta.slice(offset, offset + take)
      this.length += take
      offset += take
      if (this.tail.length < WINDOW) break
      if (cyclic(this.tail)) return true
      this.tail = this.tail.slice(STRIDE)
    }
    return false
  }
}
