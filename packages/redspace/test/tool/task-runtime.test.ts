import { describe, expect, test } from "bun:test"
import {
  boundedTaskText,
  cancelledSubagentSummary,
  compileExploreTaskPacket,
  createChildResultPacket,
  decodeTaskPacket,
  MAX_MAIN_PROJECTION_BYTES,
  PARTIAL_HANDOFF_NOTICE,
  partialSubagentFindings,
  ResultPacketSchema,
  subagentDiagnostic,
} from "../../src/tool/task-runtime"
import { Schema } from "effect"

const validPacket = {
  version: 1, goal: "Inspect the provider resolution path", profile: "explore",
  scope: { directories: ["packages/redspace/src/provider"], files: [] }, constraints: ["Do not modify files"],
  acceptance: ["Explain why the model is not listed"], verification: ["Run a read-only model listing"],
  return: "Return file references and evidence",
} as const

describe("child task runtime contract", () => {
  test("recognizes a timeout without forwarding arbitrary upstream text or confusing an interruption with failure", () => {
    const message = "Operation timed out after '30s'"
    expect(subagentDiagnostic({ name: "UnknownError", data: { message } })).toContain("timed out")
    expect(subagentDiagnostic({ name: "UnknownError", data: { message: "private response" } })).toBe("UnknownError")
    expect(subagentDiagnostic({ name: "MessageAbortedError", data: { message } })).toContain("interrupted")
  })

  test("decodes a complete task packet", () => {
    expect(decodeTaskPacket(validPacket)).toEqual(validPacket)
  })

  test("compiles the first explore profile with a bounded directory scope", () => {
    expect(compileExploreTaskPacket({ goal: validPacket.goal, directory: "packages/redspace" })).toMatchObject({
      profile: "explore", scope: { directories: ["packages/redspace"], files: [] },
    })
  })

  test("rejects packets without bounded scope or acceptance", () => {
    expect(decodeTaskPacket({ ...validPacket, scope: { directories: [], files: [] } })).toBeUndefined()
    expect(decodeTaskPacket({ ...validPacket, acceptance: [] })).toBeUndefined()
  })

  test("rejects an unknown profile and a blank goal", () => {
    expect(decodeTaskPacket({ ...validPacket, profile: "unknown" })).toBeUndefined()
    expect(decodeTaskPacket({ ...validPacket, goal: "   " })).toBeUndefined()
  })

  test("creates an honest result without fabricated verification rows", () => {
    const result = createChildResultPacket({
      packet: validPacket, status: "ready_for_review", summary: "Inspected the provider path", elapsedMs: 1200,
      termination: "normal",
    })

    expect(Schema.is(ResultPacketSchema)(result)).toBe(true)
    expect(Schema.is(ResultPacketSchema)({ ...result, status: "completed" })).toBe(false)
    expect(result.requestedScope).toEqual(["packages/redspace/src/provider"])
    expect(result.uncertainties).toEqual(["Runtime did not independently execute Task Packet verification."])
    expect("changedFiles" in result).toBe(false)
    expect("verification" in result).toBe(false)
    expect("toolCalls" in result).toBe(false)
  })

  test("keeps short reports verbatim and retains both ends at UTF-8 boundaries", () => {
    const taskID = "ses_child"
    const head = "查到问题。"
    const verdict = "验收：测试失败，补丁未推送。"
    expect(boundedTaskText(verdict, taskID)).toBe(verdict)
    const cut = boundedTaskText(head + "中".repeat(12_000) + verdict, taskID)
    expect(new TextEncoder().encode(cut).byteLength).toBeLessThanOrEqual(MAX_MAIN_PROJECTION_BYTES)
    expect(cut.startsWith(head) && cut.endsWith(verdict)).toBe(true)
    expect(cut).toContain(`open child session ${taskID}`)
    expect(cut).not.toContain("\uFFFD")
  })
})

test("only quick investigations shorten the first handoff, retaining the source and final caveat", () => {
  const lead = "/work/lib.ts:24 — handler"
  const tail = "Not checked on Windows."
  const text = lead + "\n" + "测试".repeat(2500) + "\n" + tail
  for (const goal of ["FIND quick: find the entry point", "快速定位事件来源"]) {
    const shown = boundedTaskText(text, "ses_child", goal)
    expect(Buffer.byteLength(shown)).toBeLessThanOrEqual(8192)
    expect(shown.startsWith(lead)).toBe(true)
    expect(shown.endsWith(tail)).toBe(true)
    expect(shown).toContain("ses_child")
    expect(shown).not.toContain("\uFFFD")
  }
  for (const goal of ["REVIEW quick fix", "FIND very thorough", "DESIGN"]) {
    expect(boundedTaskText(text, "ses_child", goal)).toBe(text)
  }
})

describe("cancelled subagent handoff", () => {
  const message = (role: string, parts: ReadonlyArray<{ type: string; text?: string }>) => ({ info: { role }, parts })

  test("keeps the latest non-empty assistant text and ignores user or empty parts", () => {
    const messages = [
      message("assistant", [{ type: "text", text: "earlier note" }]),
      message("user", [{ type: "text", text: "user demand" }]),
      message("assistant", [{ type: "tool-call" }, { type: "text", text: "  " }]),
      message("assistant", [{ type: "text", text: "  latest partial finding  " }]),
    ]
    expect(partialSubagentFindings(messages)).toBe("latest partial finding")
    expect(cancelledSubagentSummary(messages, "fallback")).toBe(`${PARTIAL_HANDOFF_NOTICE}\n\nlatest partial finding`)
  })

  test("falls back when no assistant text was produced", () => {
    expect(partialSubagentFindings([message("assistant", [{ type: "tool-call" }])])).toBeUndefined()
    expect(cancelledSubagentSummary([], "Explore child was cancelled before producing a final result.")).toBe(
      "Explore child was cancelled before producing a final result.",
    )
  })
})
