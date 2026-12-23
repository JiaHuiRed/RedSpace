/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { subagentLabel } from "@redcode-ai/core/util/subagent-label"
import { PathFormatterProvider } from "@tui/context/path-format"
import { projectContext } from "@tui/context/project"
import { PermissionPrompt } from "@tui/routes/session/permission"
import { QuestionPrompt } from "@tui/routes/session/question"
import { mountBackgroundDialog } from "../../fixture/background-dialog"

const source = subagentLabel({ id: "ses_task_12345678", title: "Check map (@explore subagent)" })
const base = { id: "req_a", sessionID: "ses_task_12345678" }

test("subagent attribution preserves the shell command and original workspace on allow once", async () => {
  const sent: unknown[] = []
  const request = {
    ...base,
    permission: "bash",
    metadata: {},
    patterns: ["git status"],
    always: ["git *"],
    tool: { messageID: "msg_a", callID: "call_a" },
  }
  const modal = await mountBackgroundDialog(
    () => (
      <projectContext.Provider value={{ workspace: { current: () => "parent" } } as never}>
        <PathFormatterProvider path="/project">
          <PermissionPrompt request={request} source={source} />
        </PathFormatterProvider>
      </projectContext.Provider>
    ),
    { permission: { reply: async (data: unknown) => sent.push(data) } },
    {
      data: {
        session: [{ id: base.sessionID, parentID: "ses_parent" }],
        request_workspace: { req_a: "worktree_a" },
        part: {
          msg_a: [{ type: "tool", callID: "call_a", state: { status: "running", input: { command: "git status" } } }],
        },
      },
    },
  )
  try {
    const frame = await modal.paint()
    expect(frame).toContain(source)
    expect(frame).toContain("$ git status")
    const rows = frame.split("\n")
    const row = rows.findIndex((line) => line.includes("Allow once"))
    expect(row).toBeGreaterThanOrEqual(0)
    await modal.app.mockMouse.click(rows[row]!.indexOf("Allow once") + 1, row)
    await modal.until(() => sent.length > 0)
    expect(sent).toEqual([{ requestID: base.id, workspace: "worktree_a", reply: "once" }])
  } finally {
    modal.app.renderer.destroy()
  }
})

test("a question shows the same subagent identity beside the actual question", async () => {
  const request = {
    ...base,
    questions: [{ header: "Map", question: "Which map?", options: [{ label: "A", description: "First" }] }],
  }
  const modal = await mountBackgroundDialog(
    () => (
      <projectContext.Provider value={{ workspace: { current: () => "parent" } } as never}>
        <QuestionPrompt request={request} source={source} />
      </projectContext.Provider>
    ),
    {},
  )
  try {
    const frame = await modal.paint()
    expect(frame).toContain(source)
    expect(frame).toContain("Which map?")
  } finally {
    modal.app.renderer.destroy()
  }
})
