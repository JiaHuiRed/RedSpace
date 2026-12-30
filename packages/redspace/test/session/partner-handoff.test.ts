import { expect, test } from "bun:test"
import { splitDraft, topicKey } from "@/session/partner-handoff"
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
    expect(text).toContain("voice, names, examples and shared expectations, not a progress log")
    expect(text).toContain("On completion, corrections or key decisions")
    expect(text).toContain("Skip read-only work, opt-outs and unchanged facts")
    expect(text).toContain("updating existing docs in place")
    expect(text).toContain(file.replace("RedSpace.md", "docs/diary/YYYY-MM.md"))
  }
})
