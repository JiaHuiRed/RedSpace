// 261203 Red 梦境日记解析：把 OpenClaw 旧格式和新版标题混排的 DREAMS.md 拆成可渲染条目。
// 日期时间保持日记书写时的日历与偏移，不转换到查看者时区。

export type DreamEntry = {
  key: string
  date?: string
  time?: string
  markdown: string
}

type Stamp = { date: string; time?: string }

type HeaderHit = { line: number; stamp: Stamp }

type Fence = { char: string; length: number }

const MONTHS: Record<string, number> = {
  january: 1,
  jan: 1,
  february: 2,
  feb: 2,
  march: 3,
  mar: 3,
  april: 4,
  apr: 4,
  may: 5,
  june: 6,
  jun: 6,
  july: 7,
  jul: 7,
  august: 8,
  aug: 8,
  september: 9,
  sep: 9,
  sept: 9,
  october: 10,
  oct: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12,
}

const ISO_DATE =
  /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/
const CHINESE_DATE = /^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日(?:\s*(\d{1,2})\s*[:：]\s*(\d{2}))?$/
const ENGLISH_DATE =
  /^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})\s+at\s+(\d{1,2}):(\d{2})\s*(AM|PM)(?:\s*(?:GMT|UTC)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?)?$/i
const EMPHASIS = /^(\*{1,3}|_{1,3})([\s\S]+?)\1$/
const HEADING = /^ {0,3}#{1,6}[ \t]+([\s\S]*)$/
const TITLE = /^ {0,3}#{1,6}[ \t]+dream[ \t]+diary[ \t]*#*[ \t]*$/i
const SEPARATOR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})([\s\S]*)$/
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/

export function parseDreamDiary(source: string): DreamEntry[] {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source
  const lines = text.split(/\r\n|\n|\r/)
  const headers = findHeaders(lines)
  const entries: DreamEntry[] = []
  const counters = new Map<string, number>()

  const keyOf = (stamp?: Stamp) => {
    const base = stamp ? `${stamp.date}${stamp.time ? `T${stamp.time}` : ""}` : "undated"
    const index = counters.get(base) ?? 0
    counters.set(base, index + 1)
    return `${base}#${index}`
  }

  const push = (stamp: Stamp | undefined, markdown: string) => {
    // 空条目也占用序号：之后补写正文时，同一时间戳的既有条目 key 不会错位。
    const key = keyOf(stamp)
    if (!markdown) return
    entries.push({
      key,
      ...(stamp ? { date: stamp.date } : {}),
      ...(stamp?.time ? { time: stamp.time } : {}),
      markdown,
    })
  }

  if (headers.length === 0) {
    push(undefined, cleanEntry(lines, false))
    return entries
  }

  push(undefined, cleanEntry(lines.slice(0, headers[0].line), true))
  for (let index = 0; index < headers.length; index++) {
    const start = headers[index].line + 1
    const end = index + 1 < headers.length ? headers[index + 1].line : lines.length
    push(headers[index].stamp, cleanEntry(lines.slice(start, end), true))
  }

  return entries.sort((left, right) => {
    if (!left.date && !right.date) return 0
    if (!left.date) return 1
    if (!right.date) return -1
    if (left.date === right.date) return 0
    return left.date < right.date ? 1 : -1
  })
}

function findHeaders(lines: string[]): HeaderHit[] {
  const hits: HeaderHit[] = []
  let fence: Fence | null = null

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    if (fence) {
      if (fenceCloses(line, fence)) fence = null
      continue
    }
    const open = fenceOpens(line)
    if (open) {
      fence = open
      continue
    }

    const trimmed = line.trim()
    // 标题、图注和正文里都可能出现日期文本；只有整行就是标题时才拆分。
    if (!trimmed || trimmed.startsWith(">") || !/\d/.test(trimmed)) continue

    const heading = HEADING.exec(line)
    if (heading) {
      const stamp = parseStamp(stripClosingHashes(heading[1]))
      if (stamp) hits.push({ line: index, stamp })
      continue
    }

    if (SEPARATOR.test(trimmed)) continue

    const legacy = parseLegacy(trimmed)
    if (legacy) {
      hits.push({ line: index, stamp: legacy })
      continue
    }
    const chinese = parseChinese(trimmed)
    if (chinese) hits.push({ line: index, stamp: chinese })
  }

  return hits
}

function parseStamp(text: string): Stamp | undefined {
  return parseIso(text) ?? parseChinese(text) ?? parseEnglish(text)
}

function parseIso(text: string): Stamp | undefined {
  const match = ISO_DATE.exec(text)
  if (!match) return
  return makeStamp(
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    match[4] === undefined ? undefined : Number(match[4]),
    match[5] === undefined ? undefined : Number(match[5]),
  )
}

function parseChinese(text: string): Stamp | undefined {
  const match = CHINESE_DATE.exec(text)
  if (!match) return
  return makeStamp(
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    match[4] === undefined ? undefined : Number(match[4]),
    match[5] === undefined ? undefined : Number(match[5]),
  )
}

function parseEnglish(text: string): Stamp | undefined {
  const match = ENGLISH_DATE.exec(text)
  if (!match) return
  const month = MONTHS[match[1].toLowerCase()]
  if (!month) return
  const hour12 = Number(match[4])
  if (hour12 < 1 || hour12 > 12) return
  const hour = (hour12 % 12) + (match[6].toUpperCase() === "PM" ? 12 : 0)
  return makeStamp(Number(match[3]), month, Number(match[2]), hour, Number(match[5]))
}

function parseLegacy(line: string): Stamp | undefined {
  const match = EMPHASIS.exec(line)
  if (!match) return
  return parseEnglish(match[2].trim())
}

function makeStamp(year: number, month: number, day: number, hour?: number, minute?: number): Stamp | undefined {
  if (!Number.isInteger(month) || month < 1 || month > 12) return
  if (!Number.isInteger(day) || day < 1 || day > 31) return
  const date = `${String(year).padStart(4, "0")}-${pad(month)}-${pad(day)}`
  if (hour === undefined) return { date }
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return
  if (minute === undefined || !Number.isInteger(minute) || minute < 0 || minute > 59) return
  return { date, time: `${pad(hour)}:${pad(minute)}` }
}

function pad(value: number): string {
  return String(value).padStart(2, "0")
}

function stripClosingHashes(value: string): string {
  return value.replace(/[ \t]+#+[ \t]*$/, "").trim()
}

function cleanEntry(lines: string[], stripEdgeSeparators: boolean): string {
  const kept: Array<{ text: string; separator: boolean }> = []
  let fence: Fence | null = null

  for (const raw of lines) {
    if (fence) {
      kept.push({ text: raw, separator: false })
      if (fenceCloses(raw, fence)) fence = null
      continue
    }
    const open = fenceOpens(raw)
    if (open) {
      fence = open
      kept.push({ text: raw, separator: false })
      continue
    }
    const line = stripFurniture(raw)
    if (TITLE.test(line)) continue
    kept.push({ text: line, separator: SEPARATOR.test(line.trim()) })
  }

  let start = 0
  let end = kept.length
  if (stripEdgeSeparators) {
    while (true) {
      while (start < end && !kept[start].text.trim()) start++
      if (start < end && kept[start].separator) {
        start++
        continue
      }
      break
    }
    while (true) {
      while (end > start && !kept[end - 1].text.trim()) end--
      if (end > start && kept[end - 1].separator) {
        end--
        continue
      }
      break
    }
  }
  while (start < end && !kept[start].text.trim()) start++
  while (end > start && !kept[end - 1].text.trim()) end--

  return kept
    .slice(start, end)
    .map((line) => line.text)
    .join("\n")
    .trim()
}

function stripFurniture(line: string): string {
  return line
    .replace(/<!--\s*openclaw:dreaming:diary:(?:start|end)\s*-->/gi, "")
    .replace(/<!--\s*companion-dream:[\s\S]*?-->/gi, "")
}

function fenceOpens(line: string): Fence | undefined {
  const match = FENCE_OPEN.exec(line)
  if (!match) return
  const marker = match[1]
  if (marker[0] === "`" && match[2].includes("`")) return
  return { char: marker[0], length: marker.length }
}

function fenceCloses(line: string, fence: Fence): boolean {
  const match = FENCE_CLOSE.exec(line)
  return !!match && match[1][0] === fence.char && match[1].length >= fence.length
}
