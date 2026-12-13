import { isAscii } from "node:buffer"

// 补丁门槛一直按 JS 字符串长度（UTF-16 单元）判断。每个单元至多占 3 个 UTF-8 字节，
// TextDecoder 还会分别去掉前后两个版本的 BOM。超出该上界才能直接忽略整对正文。
export const MAX_DIFF_CHARS = 256 * 1024
const MAX_PAIR_BYTES = 3 * MAX_DIFF_CHARS + 6

// cat-file --batch 的行头和正文都可能跨越 stdout 分块。只暂存当前文件的一对版本，
// 仍逐个检查长度和分隔符，协议不完整则放弃整批，交回原来的 git show 回退。
export function batchReader(refs: readonly { file: string; side: "before" | "after" }[]) {
  const files = new Map<string, [string, string]>()
  const decoder = new TextDecoder()
  const parts: Uint8Array[] = []
  let index = 0
  let header = ""
  let remaining: number | undefined
  let size = 0
  let before = 0
  let valid = true

  function finish() {
    const ref = refs[index++]
    if (ref.side === "before") before = size
    if (refs[index]?.file === ref.file) return
    if (size <= MAX_PAIR_BYTES && (size <= MAX_DIFF_CHARS || !parts.every(isAscii))) {
      const pair = parts.length === 1 ? parts[0] : Buffer.concat(parts, size)
      const left = decoder.decode(pair.subarray(0, before))
      const right = decoder.decode(pair.subarray(before))
      if (left.length + right.length <= MAX_DIFF_CHARS) files.set(ref.file, [left, right])
    }
    parts.length = 0
    size = before = 0
  }

  function consume(chunk: Uint8Array) {
    let offset = 0
    while (offset < chunk.length) {
      if (index >= refs.length) return false
      if (remaining === undefined) {
        const end = chunk.indexOf(10, offset)
        header += decoder.decode(chunk.subarray(offset, end < 0 ? chunk.length : end))
        if (header.length > 65536) return false
        if (end < 0) return true
        offset = end + 1
        const line = header
        header = ""
        if (line.endsWith(" missing")) {
          finish()
          continue
        }
        const match = line.match(/^[0-9a-f]+ blob (\d+)$/)
        if (!match) return false
        remaining = Number(match[1])
        if (!Number.isSafeInteger(remaining)) return false
        size += remaining
      }
      const length = Math.min(remaining, chunk.length - offset)
      if (length && size <= MAX_PAIR_BYTES) parts.push(chunk.subarray(offset, offset + length))
      remaining -= length
      offset += length
      if (offset === chunk.length) return true
      if (chunk[offset++] !== 10) return false
      remaining = undefined
      finish()
    }
    return true
  }

  return {
    write(chunk: Uint8Array) {
      valid &&= consume(chunk)
    },
    result: () => valid && index === refs.length ? files : undefined,
  }
}
