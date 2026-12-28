const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", '"': '"', "\\": "\\", "/": "/" }

// 工具参数随 delta 累积。预览只解析新增部分，保留末尾窗口和完整行数。
export class PartialJsonStringReader {
  private value = ""
  private lineCount = 0
  private at = -1 // 下一个待消费的 raw 下标；-1 表示还没定位到值的起始引号
  private searchFrom = 0
  private done = false
  private lastRawLength = 0

  constructor(
    private readonly key: string,
    private readonly tailChars = 4096,
  ) {}

  /** 完整值的行数（value 被裁剪后仍准确，预览用它显示总行数） */
  get lines() {
    return this.lineCount + 1
  }

  reset() {
    this.value = ""
    this.lineCount = 0
    this.at = -1
    this.searchFrom = 0
    this.done = false
    this.lastRawLength = 0
  }

  read(raw: string): { value: string; complete: boolean } | undefined {
    // 新的短输入也要重置已完成的预览。
    if (raw.length < this.lastRawLength) this.reset()
    this.lastRawLength = raw.length
    if (this.done) return { value: this.value, complete: true }
    if (this.at < 0) {
      const marker = `"${this.key}"`
      const keyIdx = raw.indexOf(marker, this.searchFrom)
      if (keyIdx < 0) {
        this.searchFrom = Math.max(0, raw.length - marker.length + 1)
        return undefined
      }
      this.searchFrom = keyIdx
      const colon = raw.indexOf(":", keyIdx + marker.length)
      if (colon < 0) return undefined
      let i = colon + 1
      while (i < raw.length && /\s/.test(raw[i])) i++
      if (raw[i] !== '"') return undefined
      this.at = i + 1
    }
    while (this.at < raw.length) {
      const ch = raw[this.at]
      if (ch === "\\") {
        const next = raw[this.at + 1]
        // 尾部挂在半个转义上：停在这里，下次 delta 到了继续
        if (next === undefined) return { value: this.value, complete: false }
        if (next === "u") {
          const hex = raw.slice(this.at + 2, this.at + 6)
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) return { value: this.value, complete: false }
          this.push(String.fromCharCode(Number.parseInt(hex, 16)))
          this.at += 6
          continue
        }
        const mapped = ESCAPES[next]
        if (mapped === undefined) return { value: this.value, complete: false }
        this.push(mapped)
        this.at += 2
        continue
      }
      if (ch === '"') {
        this.done = true
        this.at = raw.length
        return { value: this.value, complete: true }
      }
      // 连续的普通文本按段追加。
      const quote = raw.indexOf('"', this.at)
      const escape = raw.indexOf("\\", this.at)
      const end = quote < 0 ? (escape < 0 ? raw.length : escape) : escape < 0 ? quote : Math.min(quote, escape)
      this.push(raw.slice(this.at, end))
      this.at = end
    }
    return { value: this.value, complete: false }
  }

  private push(chunk: string) {
    this.value += chunk
    for (let i = chunk.indexOf("\n"); i >= 0; i = chunk.indexOf("\n", i + 1)) this.lineCount++
    // 超过两倍窗口才裁一次，均摊 O(1)；预览只要尾部，裁掉的前缀不再需要
    if (this.value.length > this.tailChars * 2) this.value = this.value.slice(-this.tailChars)
  }
}
