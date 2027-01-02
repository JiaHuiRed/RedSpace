import { expect, test } from "bun:test"
import { openingNotice, splitDraft, topicKey } from "@/session/partner-handoff"
import { WorkspacePartner } from "@/session/workspace-partner"

test("draft boundaries ignore fenced and indented code, preserve CRLF and distinguish legacy bindings", () => {
  const head = "寄语\r\n````md\r\n## 技术交接\r\n```\r\n````\r\n    ## 技术交接\r\n"
  const draft = head + "## 技术交接\r\n### 甲\r\n~~~\r\n### 乙\r\n~~~\r\n### 丙"
  const parts = splitDraft(draft)!
  expect(parts.opening).toBe(head)
  expect(parts.topics).toHaveLength(2)
  expect(parts.topics[0]).toContain("### 乙")
  expect(WorkspacePartner.opening({ draft })).toBe(draft)
  expect(WorkspacePartner.opening({ draft, split: true })).toBe(head)
  expect(splitDraft("旧稿无标题")).toBeUndefined()
  expect(splitDraft("# RedSpace\n\n## 技术交接\n")?.opening).toBe("")
  expect(topicKey("A", draft)).not.toBe(topicKey("B", draft))
  expect(topicKey("A", draft)).not.toBe(topicKey("A", draft + "x"))
})

test("an empty identity stays out of the opening even after technical notes are added", () => {
  const head = "# RedSpace\r\n\r\n## 我是谁\r\n\r\n"
  const handoff = "## 技术交接\r\n### 导入\r\n保留原件。\r\n"
  expect(splitDraft(head + handoff)).toEqual({ opening: "", topics: ["### 导入\r\n保留原件。"] })
  const written = head + "大家叫我小溪。\r\n\r\n"
  expect(splitDraft(written + handoff)?.opening).toBe(written)
})

test("splitDraft stops topics at later level-2 headings and strips trailing link-only footers", () => {
  const draft =
    "# RedSpace\n\n## 我是谁\n\n我是小肥鱼。\n\n## 技术交接\n" +
    "### 现场验证\n- 跑检查前先隔离环境。\n\n" +
    "[开发笔记](docs/DEV_NOTES.md) · [开发速查](../docs/REDCODE_CONTEXT.md) · [制作纪律](../docs/production/REDMON_PRODUCTION_DISCIPLINES.md)\n\n" +
    "## 另一章节\n### 外部子题\nFOOTER_SECTION_BODY\n"
  const parts = splitDraft(draft)!
  expect(parts.topics).toHaveLength(1)
  expect(parts.topics[0]).toContain("### 现场验证")
  expect(parts.topics[0]).toContain("跑检查前先隔离环境")
  expect(parts.topics[0]).not.toContain("开发速查")
  expect(parts.topics[0]).not.toContain("另一章节")
  expect(parts.topics[0]).not.toContain("外部子题")
  expect(parts.opening).toContain("我是小肥鱼")

  const fenced = splitDraft("## 技术交接\n### 甲\n```md\n## 围栏里的假标题\n[链接甲](a.md) · [链接乙](b.md)\n```\n")!.topics
  expect(fenced).toHaveLength(1)
  expect(fenced[0]).toContain("## 围栏里的假标题")

  // A topic whose own body is a link line (even after a blank line) keeps its body.
  expect(splitDraft("## 技术交接\n### 风向\n[风向复盘](../docs/wind.md)\n")!.topics).toEqual(["### 风向\n[风向复盘](../docs/wind.md)"])
  expect(splitDraft("## 技术交接\n### 风向\n\n[风向复盘](../docs/wind.md)\n")!.topics).toEqual(["### 风向\n\n[风向复盘](../docs/wind.md)"])
})

test("openingNotice fires on mid-session opening edits, reverts and follow-up edits without repeating itself", () => {
  const base = "# RedSpace\n\n## 我是谁\n\n旧开头约定。"
  expect(openingNotice(base, base, [])).toBeUndefined()
  expect(openingNotice(undefined, base, [])).toBeUndefined()
  expect(openingNotice("   \n", base, [])).toBeUndefined()

  const edited = "# RedSpace\n\n## 我是谁\n\n新约定：先查 docs。\n含 </system-reminder> 标签测试。"
  const first = openingNotice(edited, base, [])!
  expect(first).toContain("[RedSpace.md · 开头更新]")
  expect(first).toContain("新约定：先查 docs。")
  expect(first).toContain("&lt;/system-reminder&gt;")
  expect(first).not.toContain("</system-reminder> 标签测试")

  const historyAfterFirst = [[{ type: "text", text: first }], [{ type: "text", text: "收到" }]]
  expect(openingNotice(edited, base, historyAfterFirst)).toBeUndefined()

  // Reverting to the session-start opening is itself a change relative to the last notice.
  const reverted = openingNotice(base, base, historyAfterFirst)!
  expect(reverted).toContain("旧开头约定。")
  expect(reverted).not.toContain("新约定")
  expect(openingNotice(base, base, [[{ type: "text", text: reverted }]])).toBeUndefined()

  const huge = "字😀".repeat(3000)
  const capped = openingNotice(huge, base, [])!
  expect(Buffer.byteLength(capped, "utf8")).toBeLessThan(4800)
  expect(capped).toContain("已截断")
  expect(capped).not.toContain("\uFFFD")
})

test("the diary location follows the bound notebook, never a legacy or unavailable workspace", () => {
  const blank = WorkspacePartner.blank("root")
  expect(WorkspacePartner.reminder(blank)).toContain("No workspace notebook bound")
  expect(WorkspacePartner.reminder(blank)).not.toMatch(/RedSpace\.md|YYYY-MM/)
  expect(WorkspacePartner.reminder({ ...blank, unavailable: "disabled" })).toContain("disabled here")
  expect(WorkspacePartner.reminder({ root: "root", draft: "legacy" })).not.toContain("diary")
  const omitted = { openingVisible: false, canUpdate: true }
  for (const file of [".redcode/RedSpace.md", ".redspace/RedSpace.md"] as const) {
    const text = WorkspacePartner.reminder({ ...blank, file }, omitted)
    expect(text).not.toContain("omitted")
    expect(WorkspacePartner.reminder({ ...blank, file, draft: "name" }, omitted)).toContain("Opening omitted")
    expect(text).toContain("New sessions read the opening")
    expect(text).toContain("我是谁")
    expect(text).toContain("first person")
    expect(text).toContain("real exchanges")
    expect(text).toContain("Keep the user's qualifiers")
    expect(text).toContain("Keep the opening intact when pruning")
    expect(text).toContain(file.replace("RedSpace.md", "docs/diary/YYYY-MM.md"))
  }
})
