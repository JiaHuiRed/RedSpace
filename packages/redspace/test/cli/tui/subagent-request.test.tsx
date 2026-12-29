/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { onCleanup, onMount } from "solid-js"
import { subagentLabel } from "@redcode-ai/core/util/subagent-label"
import { PathFormatterProvider } from "@tui/context/path-format"
import { projectContext } from "@tui/context/project"
import { OPENCODE_BASE_MODE, useOpencodeKeymap, useOpencodeModeStack } from "@tui/keymap"
import { PermissionPrompt } from "@tui/routes/session/permission"
import { QuestionPrompt } from "@tui/routes/session/question"
import { mountBackgroundDialog } from "../../fixture/background-dialog"

const source = subagentLabel({ id: "ses_task_12345678", title: "Check map (@explore subagent)" })
const base = { id: "req_a", sessionID: "ses_task_12345678" }

// The fixture opens a modal, but the session renders permission prompts in base mode.
function SessionKeys(props: { always: boolean }) {
  const modes = useOpencodeModeStack()
  const keymap = useOpencodeKeymap()
  onMount(() => onCleanup(modes.push(OPENCODE_BASE_MODE)))
  onMount(() => {
    expect(keymap.getCommands().some((cmd) => cmd.name === "permission.prompt.allow.always")).toBe(props.always)
  })
  return null
}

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
          <SessionKeys always />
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
    expect(frame).toContain("Allow always")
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

test.each(["destructive", "bash", "edit", "delete"])("one-shot %s shows all targets without persistent approval", async (permission) => {
  const sent: unknown[] = []
  const patterns = permission === "edit" || permission === "delete" ? ["src/.env", "backup/.env"] : ["echo first", "echo second"]
  const metadata = { redline: true, ...(permission === "edit" && { filepath: patterns.join(", ") }) }
  const request = { ...base, permission, patterns, metadata, always: [] }
  const modal = await mountBackgroundDialog(
    () => (
      <projectContext.Provider value={{ workspace: { current: () => "parent" } } as never}>
        <PathFormatterProvider path="/project">
          <PermissionPrompt request={request} />
          <SessionKeys always={false} />
        </PathFormatterProvider>
      </projectContext.Provider>
    ),
    { permission: { reply: async (data: unknown) => sent.push(data) } },
    { data: { session: [], request_workspace: {} } },
  )
  try {
    const frame = await modal.paint()
    for (const target of patterns) expect(frame).toContain(target)
    expect(frame.toLowerCase()).not.toContain("always")
    modal.app.mockInput.pressEnter({ ctrl: true, shift: true })
    expect(await modal.paint()).toContain("Allow once")
    expect(sent).toHaveLength(0)
    modal.app.mockInput.pressEnter()
    await modal.until(() => sent.length > 0)
    expect(sent).toEqual([{ requestID: base.id, workspace: "parent", reply: "once" }])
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
