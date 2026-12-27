/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import type { TuiPluginApi } from "@redcode-ai/plugin/tui"
import type { Message, Part, ProviderQuota } from "@redcode-ai/sdk/v2"
import { createSignal } from "solid-js"
import { context as LocalContext } from "../../../src/cli/cmd/tui/context/local"
import { QuotaView } from "../../../src/cli/cmd/tui/feature-plugins/sidebar/quota"
import { TaskModelNotice } from "../../../src/cli/cmd/tui/routes/session/task-model-notice"
import { createTuiPluginApi } from "../../fixture/tui-plugin"

const quota = (providerID: string, planType: string): ProviderQuota => ({ providerID, capturedAt: 1, planType })

test("the sidebar shows a recovered task for its turn, including detached background results", async () => {
  const saved = { modelFallback: "quota_exhausted", model: { providerID: "backup", modelID: "strong" } }
  const base = { id: "part", sessionID: "parent" }
  const parts: Record<string, Part[]> = {
    task: [
      {
        ...base,
        messageID: "task",
        type: "tool",
        callID: "call",
        tool: "task",
        state: {
          status: "completed",
          input: {},
          title: "Task",
          output: "done",
          metadata: saved,
          time: { start: 0, end: 1 },
        },
      },
    ],
    user: [{ ...base, messageID: "user", type: "text", text: "Next turn" }],
    receipt: [{ ...base, messageID: "receipt", type: "text", synthetic: true, text: "Task result", metadata: saved }],
  }
  const [messages, setMessages] = createSignal<Pick<Message, "id" | "role">[]>([])
  const app = await testRender(() => <TaskModelNotice messages={messages()} parts={parts} color="white" />, {
    width: 48,
    height: 4,
  })
  try {
    const frame = async () => {
      await app.renderOnce()
      return app.captureCharFrame()
    }
    expect(await frame()).not.toContain("backup/strong")
    setMessages([{ id: "task", role: "assistant" }])
    expect(await frame()).toContain("backup/strong")
    setMessages((previous) => [...previous, { id: "user", role: "user" }])
    expect(await frame()).not.toContain("backup/strong")
    setMessages((previous) => [...previous, { id: "receipt", role: "user" }])
    expect(await frame()).toContain("backup/strong")
  } finally {
    app.renderer.destroy()
  }
})

test("quota sidebar follows the live model selection", async () => {
  const [providerID, setProviderID] = createSignal("openai")
  const week = { usedPercent: 2, windowMinutes: 10080, resetAfterSeconds: 0, resetAt: 0 }
  const [plan, setPlan] = createSignal<ProviderQuota>({
    ...quota("openai", "plus"), primary: { ...week, windowMinutes: 300 }, secondary: week,
  })
  const api = createTuiPluginApi({
    client: { provider: { quota: async () => ({ data: [] }) } } as unknown as TuiPluginApi["client"],
    state: { provider_quota: () => [quota("zhipuai-coding-plan", "GLM"), quota("zhipuai-coding-plan", "Max"), plan()] },
  })
  const app = await testRender(
    () => (
      <LocalContext.Provider
        value={{ model: { current: () => ({ providerID: providerID(), modelID: "test-model" }) } } as never}
      >
        <QuotaView api={api} session_id="s1" />
      </LocalContext.Provider>
    ),
    { width: 60, height: 20 },
  )
  try {
    await app.renderOnce()
    const first = app.captureCharFrame()
    expect(first.indexOf("plus")).toBeLessThan(first.indexOf("GLM"))
    expect(first.split("\n").find((line) => line.includes("plus"))).toContain("当前")
    expect(first).toContain("5h")
    expect(first).toContain("7d")
    setPlan({ ...quota("openai", "pro"), primary: { ...week, usedPercent: 99.998 }, secondary: { ...week, windowMinutes: 90 } })
    await app.renderOnce()
    const changed = app.captureCharFrame()
    expect(changed).not.toContain("5h")
    expect(changed).toContain("7d")
    expect(changed).toContain("90m")
    expect(changed).toContain(">99.9%")

    setProviderID("zhipuai-coding-plan")
    await app.renderOnce()
    const next = app.captureCharFrame()
    expect(next.indexOf("GLM")).toBeLessThan(next.indexOf("pro"))
    expect(next).toContain("当前供应商 · zhipuai-coding-plan")
    expect(next.split("\n").find((line) => line.includes("GLM"))).not.toContain("当前")
  } finally {
    app.renderer.destroy()
  }
})
