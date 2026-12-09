import { expect, test } from "bun:test"
import type { AssistantMessage, ToolPart } from "@redcode-ai/sdk/v2/client"
import { collectTurnChecks, directRerun } from "./turn-verification"

const directory = "D:/RedSpace"
const userMessageID = "user-a"
const message = { id: "assistant-a", parentID: userMessageID } as AssistantMessage
const tool = (command: string, output: string, exit?: number | null, workdir?: string, name = "bash"): ToolPart => ({
  id: command, messageID: message.id, sessionID: "ses-1", callID: command, type: "tool", tool: name,
  state: { status: "completed", input: { command, workdir }, metadata: { exit }, output, title: "", time: { start: 1, end: 2 } },
})
const checks = (...parts: ToolPart[]) => collectTurnChecks({ directory, userMessageID, messages: [message], parts: () => parts })

test("Bun uses real summary and resolves a failure from the runner's working directory", () => {
  const [run] = checks(tool("bun test src/login.test.ts", [
    "bun test v1.3.0", "", "src/login.test.ts:", "error: expected true",
    "    at <anonymous> (D:\\RedSpace\\packages\\app\\src\\login.test.ts:47:9)",
    "(fail) accepts valid login [8.51ms]", "", " 3 pass", " 1 fail", " 1 skip",
  ].join("\r\n"), 1, "packages/app"))
  expect(run?.status).toBe("failed")
  expect(run?.counts).toMatchObject({ passed: 3, failed: 1, skipped: 1 })
  expect(run?.failures).toEqual([{ name: "accepts valid login", path: "packages/app/src/login.test.ts", line: 47 }])
})

test("Playwright reads actual runner counts, preserves checkout roots, and never creates an outside file link", () => {
  const [run] = checks(tool("bun x playwright test --project chromium", [
    "\x1b[31m  1) [chromium] › e2e/login.spec.ts:420:5 › login shows a warning ───\x1b[0m",
    "  2) [chromium] › D:\\someone-else\\hidden.spec.ts:3:1 › outside",
    "  3) [chromium] › ../hidden.spec.ts:3:1 › traversal", "  3 failed", "  5 passed (4s)", "  1 flaky",
  ].join("\n"), 1))
  expect(run?.counts).toMatchObject({ passed: 5, failed: 3, flaky: 1 })
  expect(run?.failures).toEqual([
    { name: "login shows a warning", path: "e2e/login.spec.ts", line: 420 },
    { name: "outside", path: undefined, line: 3 },
    { name: "traversal", path: undefined, line: 3 },
  ])
})

test("does not infer passing tests from a successful shell, ignored agent directions, or browser clicks", () => {
  const found = checks(
    tool("echo bun test", "10 pass", 0),
    tool("bun test", "other output but no test summary", 0),
    tool("bun test", "3 pass", null),
    tool("browser only", '[{"action":"click","ok":true}]', undefined, undefined, "webqa_webqa_interact"),
    tool("browser verification", '[{"action":"waitFor","mode":"selector","ok":true},{"action":"waitFor","error":"timed out"}]', undefined, undefined, "webqa_webqa_interact"),
  )
  expect(found.map((row) => [row.runner, row.status])).toEqual([["bun", "unknown"], ["bun", "unknown"], ["webqa", "failed"]])
})

test("does not borrow reports from other turns or a denied command", () => {
  const denied = tool("bun test", "9 pass", 0)
  if (denied.state.status === "completed") denied.state.metadata.blocked = true
  expect(checks(denied)).toEqual([])
  expect(collectTurnChecks({ directory, userMessageID: "other", messages: [message], parts: () => [tool("bun test", "9 pass", 0)] })).toEqual([])
})

test("rerun keeps explicit configuration and only targets a literal test location or title", () => {
  const [pw] = checks(tool("bun x playwright test --project chromium --config=e2e/config.ts e2e/workspace.spec.ts",
    "  1) [chromium] › e2e/workspace.spec.ts:420:5 › workspace picker opens", 1))
  expect(directRerun(pw!, pw!.failures[0]!)).toBe('!bun x playwright test --project chromium --config=e2e/config.ts "e2e/workspace[.]spec[.]ts:420"')
  const [bun] = checks(tool("bun test --preload ./happydom.ts src/login.test.ts",
    "src/login.test.ts:\n(fail) starts session [3.2ms]\n1 fail", 1))
  expect(directRerun(bun!, bun!.failures[0]!)).toBe('!bun test --preload ./happydom.ts "./src/login.test.ts" --test-name-pattern "^starts session$"')
  expect(directRerun(bun!, { name: "x$(echo changed)", path: "src/login.test.ts" })).toBeUndefined()
  expect(directRerun(pw!, { name: "unsafe", path: "src/../escape.spec.ts", line: 2 })).toBeUndefined()
  expect(directRerun({ ...pw!, workdir: "packages/app" }, pw!.failures[0]!)).toBeUndefined()
})
