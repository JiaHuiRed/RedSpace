export type LyricLine = { time: number; text: string }
export const lyricLimit = 512 * 1024
export const lyricKey = (path: string) => path.replace(/\.[^./]+$/, "").toLowerCase()

export function decodeLyrics(bytes: Uint8Array) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes)
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes)
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder("gb18030").decode(bytes)
  }
}

export function parseLyrics(text: string): LyricLine[] {
  const offset = Number(/\[offset:\s*([+-]?\d+)\s*\]/i.exec(text)?.[1] ?? 0)
  const lines = new Map<number, string[]>()
  for (const row of text.split(/\r?\n|\r/)) {
    const times = [...row.matchAll(/\[(\d+):([0-5]\d)(?:[.:](\d{1,3}))?\]/g)]
    if (!times.length) continue
    const last = times[times.length - 1]
    const words = row.slice(last.index + last[0].length).trim()
    for (const match of times) {
      const time = (Number(match[1]) * 60 + Number(match[2])) * 1000 + Number((match[3] ?? "").padEnd(3, "0")) - offset
      const atTime = lines.get(time) ?? []
      if (words && !atTime.includes(words)) atTime.push(words)
      lines.set(time, atTime)
    }
  }
  return [...lines].sort(([a], [b]) => a - b).map(([time, words]) => ({ time: time / 1000, text: words.join(" · ") }))
}

export function lyricAt(lines: readonly LyricLine[], seconds: number) {
  let lo = 0,
    hi = lines.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (lines[mid].time <= seconds) lo = mid + 1
    else hi = mid
  }
  return lines[lo - 1]?.text || undefined
}
