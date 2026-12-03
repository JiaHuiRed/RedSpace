import { describe, expect, test } from "bun:test"
import { parseDreamDiary } from "./dream-diary"

describe("parseDreamDiary", () => {
  test("reads the legacy screenshot shape with italic English headers between separators", () => {
    const source = `# Dream Diary

---

*September 29, 2026 at 10:05 PM GMT+8*

I dreamed I was a whale swimming through a warm sea of rice porridge.

---

*September 30, 2026 at 8:15 AM GMT+8*

I ate a giant plate of chicken and the bones turned into code.
`
    const entries = parseDreamDiary(source)

    expect(entries.map((entry) => [entry.date, entry.time, entry.markdown])).toEqual([
      ["2026-09-30", "08:15", "I ate a giant plate of chicken and the bones turned into code."],
      ["2026-09-29", "22:05", "I dreamed I was a whale swimming through a warm sea of rice porridge."],
    ])
  })

  test("mixes new headers and legacy entries without inventing dates", () => {
    const source = `<!-- openclaw:dreaming:diary:start -->
# Dream Diary

*September 29, 2026 at 10:05 PM GMT+8*

Legacy dream about noodles.

## 2026-12-03 21:40

New dream about dumplings.

<!-- openclaw:dreaming:diary:end -->
`
    const entries = parseDreamDiary(source)

    expect(entries.map((entry) => [entry.date, entry.time, entry.markdown])).toEqual([
      ["2026-12-03", "21:40", "New dream about dumplings."],
      ["2026-09-29", "22:05", "Legacy dream about noodles."],
    ])
  })

  test("keeps source order for two dreams on the same day and gives them distinct stable keys", () => {
    const source = `## 2026-12-03 08:00

Morning dream.

## 2026-12-03 23:00

Night dream.
`
    const entries = parseDreamDiary(source)

    expect(entries.map((entry) => entry.markdown)).toEqual(["Morning dream.", "Night dream."])
    expect(new Set(entries.map((entry) => entry.key)).size).toBe(2)
    expect(entries[0].key).toBe("2026-12-03T08:00#0")
    expect(entries[1].key).toBe("2026-12-03T23:00#0")

    const appended = parseDreamDiary(`${source}
## 2026-12-04 07:00

Newest dream.
`)
    const keys = new Map(entries.map((entry) => [entry.markdown, entry.key]))
    for (const entry of appended) {
      if (entry.markdown === "Morning dream." || entry.markdown === "Night dream.") {
        expect(entry.key).toBe(keys.get(entry.markdown)!)
      }
    }
  })

  test("sorts dates across months newest first", () => {
    const source = `### 2026-01-31

January dream.

## 2026-12-01

December dream.

## 2026-11-15

November dream.
`
    expect(parseDreamDiary(source).map((entry) => entry.date)).toEqual(["2026-12-01", "2026-11-15", "2026-01-31"])
  })

  test("never splits on separators or date-like lines inside fenced code or blockquotes", () => {
    const source = `## 2026-12-03

Before the fence.

\`\`\`md
---
## 2020-01-01
\`\`\`

After the fence.

> ## 2020-01-02

> 2026年1月1日
`
    const entries = parseDreamDiary(source)

    expect(entries).toHaveLength(1)
    expect(entries[0].date).toBe("2026-12-03")
    expect(entries[0].markdown).toBe(`Before the fence.

\`\`\`md
---
## 2020-01-01
\`\`\`

After the fence.

> ## 2020-01-02

> 2026年1月1日`)
  })

  test("does not split on date-like text inside a paragraph", () => {
    const source = `## 2026-12-03

The dream on 2026-12-04 22:00 was strange, and ## 2020-01-01 stayed inline.
Trailing prose line.

> Quoted 2026-12-05 09:00 text.
`
    const entries = parseDreamDiary(source)

    expect(entries).toHaveLength(1)
    expect(entries[0].date).toBe("2026-12-03")
    expect(entries[0].markdown).toContain("2026-12-04 22:00")
    expect(entries[0].markdown).toContain("## 2020-01-01")
    expect(entries[0].markdown).toContain("> Quoted 2026-12-05 09:00 text.")
  })

  test("handles CRLF and a BOM", () => {
    const source = "\uFEFF## 2026-12-03 21:40\r\n\r\nA dream in two lines.\r\nSecond line.\r\n"
    const entries = parseDreamDiary(source)

    expect(entries).toHaveLength(1)
    expect(entries[0].date).toBe("2026-12-03")
    expect(entries[0].time).toBe("21:40")
    expect(entries[0].markdown).toBe("A dream in two lines.\nSecond line.")
  })

  test("keeps the undated intro as its own entry after the dated ones", () => {
    const source = `I never wrote a date for this one.

## 2026-12-03

Dated dream.
`
    const entries = parseDreamDiary(source)

    expect(entries).toHaveLength(2)
    expect(entries[0].date).toBe("2026-12-03")
    expect(entries[1].date).toBeUndefined()
    expect(entries[1].markdown).toBe("I never wrote a date for this one.")
    expect(entries[1].key).toBe("undated#0")
  })

  test("strips marker comments and the document title while keeping the rest of the Markdown", () => {
    const source = `<!-- openclaw:dreaming:diary:start -->
# Dream Diary

<!-- companion-dream:2026-12-03T21:40:00+08:00 -->

## 2026-12-03T21:40:00+08:00

Body with **bold**, _emphasis_, and a list:

- one
- two

> quote

<!-- openclaw:dreaming:diary:end -->`
    const entries = parseDreamDiary(source)

    expect(entries).toHaveLength(1)
    expect(entries[0].date).toBe("2026-12-03")
    expect(entries[0].time).toBe("21:40")
    expect(entries[0].markdown).toBe(`Body with **bold**, _emphasis_, and a list:

- one
- two

> quote`)
    expect(entries[0].markdown).not.toContain("<!--")
    expect(entries[0].markdown).not.toContain("# Dream Diary")
  })

  test("reads plain Chinese headers and Chinese date-only headers", () => {
    const source = `2026年12月3日 21:40

梦到一条大鱼。

2026年12月2日

梦到一大碗米饭。
`
    const entries = parseDreamDiary(source)

    expect(entries.map((entry) => [entry.date, entry.time, entry.markdown])).toEqual([
      ["2026-12-03", "21:40", "梦到一条大鱼。"],
      ["2026-12-02", undefined, "梦到一大碗米饭。"],
    ])
  })

  test("parses an 8 MiB archive without pathological backtracking", () => {
    const chunks: string[] = []
    let size = 0
    let index = 0
    while (size < 8 * 1024 * 1024) {
      const month = String((index % 12) + 1).padStart(2, "0")
      const day = String((index % 28) + 1).padStart(2, "0")
      const hour = String(index % 24).padStart(2, "0")
      const chunk = `## 2026-${month}-${day} ${hour}:00\n\nDream number ${index}: ${"x".repeat(80)}\n\n`
      chunks.push(chunk)
      size += chunk.length
      index++
    }

    const started = performance.now()
    const entries = parseDreamDiary(chunks.join(""))
    const elapsed = performance.now() - started

    expect(entries.length).toBeGreaterThan(1000)
    expect(elapsed).toBeLessThan(2000)
  })
})
