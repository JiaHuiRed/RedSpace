/** @jsxImportSource @opentui/solid */
import { afterEach, expect, test } from "bun:test"
import { PathFormatterProvider } from "@tui/context/path-format"
import { AssistantMessage } from "@tui/routes/session/index"
import { ToastProvider } from "@tui/ui/toast"
import { destroyFrame, frameText, mountFrame } from "./lib/transcript"

afterEach(destroyFrame)

const lines = Array.from({ length: 14 }, (_, i) => `check step ${i + 1} ...`)
const message = {
  id: "msg_shell",
  role: "assistant",
  sessionID: "ses_snapshot",
  providerID: "test",
  modelID: "test",
  agent: "build",
  mode: "build",
  time: { created: 1000, completed: 20_000 },
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  cost: 0,
  path: { cwd: "/repo", root: "/repo" },
} as never
const input = { command: "pwsh -File scripts/check.ps1", description: "运行项目全量检查", workdir: "." }
const previewDirectory = process.env.REDCODE_SHELL_CARD_CAPTURE

async function render(state: Record<string, unknown>, width = 80, compact = false) {
  const part = {
    id: "tool_shell",
    messageID: "msg_shell",
    sessionID: "ses_snapshot",
    callID: "call_shell",
    type: "tool",
    tool: "bash",
    state: { input, title: input.description, ...state },
  } as never
  return mountFrame(
    () => (
      <PathFormatterProvider path="/repo">
        <ToastProvider>
          <AssistantMessage message={message} parts={[part]} last={true} />
        </ToastProvider>
      </PathFormatterProvider>
    ),
    { width, height: 32, session: { width, showDetails: () => !compact, resultView: () => compact } },
  )
}

async function capture(name: string, app: Awaited<ReturnType<typeof render>>) {
  if (previewDirectory) await Bun.write(`${previewDirectory}/${name}.json`, JSON.stringify(app.captureSpans()))
}

test("显示退出状态与耗时，长日志从结果尾部预览，点击可还原", async () => {
  const output = [...lines, "133 passed, 30 subtests passed", "[check] backend ok (18s)"].join("\n")
  const app = await render({
    status: "completed",
    output,
    metadata: { exit: 0, output: "[check] backend ok (18s)" },
    time: { start: 1000, end: 19000 },
  })
  const frame = frameText(app)
  expect(frame).toContain("执行成功 · 18s")
  expect(frame).toContain("133 passed")
  expect(frame).not.toContain("check step 1 ...")
  expect(frame).toContain("复制命令")
  expect(frame).toContain("复制输出")
  await capture("success", app)

  const row = frame.split("\n").findIndex((line) => line.includes("展开输出"))
  await app.mockMouse.click(5, row)
  await app.renderOnce()
  expect(frameText(app)).toContain("check step 1 ...")
  expect(frameText(app)).toContain("收起输出")
})

test("窄窗口标出非零退出码并保留错误尾部；运行中不冒充完成", async () => {
  const output = [...lines, "ERROR: fixture missing"].join("\n")
  const app = await render(
    { status: "completed", output, metadata: { exit: 2, output }, time: { start: 1000, end: 4200 } },
    56,
    true,
  )
  expect(frameText(app)).toContain("执行失败 · exit 2 · 3s")
  expect(frameText(app)).toContain("ERROR: fixture missing")
  expect(frameText(app)).not.toContain("执行成功")
  await capture("failure", app)
  destroyFrame()
  const running = await render({ status: "running", metadata: { output: "Running tests..." }, time: { start: 1000 } })
  expect(frameText(running)).toContain("运行中")
  expect(frameText(running)).toContain("Running tests...")
  await capture("running", running)
})
