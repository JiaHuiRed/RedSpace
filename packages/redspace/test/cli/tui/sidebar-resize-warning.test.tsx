/** @jsxImportSource @opentui/solid */
import { expect, spyOn, test } from "bun:test"
import { EventEmitter } from "node:events"
import { createSignal, Show } from "solid-js"
import { ResizeWarning } from "@tui/routes/session/sidebar"
import { captureResizeWarnings, getLogs } from "@tui/util/console-hijack"
import { destroyFrame, mountFrame } from "./lib/transcript"

test("侧栏只在窗口监听超限时出现，关闭侧栏和恢复时都保留草稿焦点", async () => {
  const [sidebar, setSidebar] = createSignal(false)
  const app = await mountFrame(
    () => (
      <box flexDirection="row">
        <input id="draft" focused flexGrow={1} />
        <Show when={sidebar()}>
          <box width={24}>
            <ResizeWarning />
          </box>
        </Show>
      </box>
    ),
    { width: 60, height: 8 },
  )
  const renderer = app.renderer
  const limit = renderer.getMaxListeners()
  const listen = () => {}
  const original = process.emitWarning
  captureResizeWarnings(renderer)
  try {
    const baseline = renderer.listenerCount("resize")
    for (let i = baseline; i < limit; i++) renderer.on("resize", listen)
    setSidebar(true)
    await app.renderOnce()
    const healthy = app.captureCharFrame()
    expect(healthy).not.toContain("终端告警")
    expect(renderer.listenerCount("resize")).toBe(limit)

    setSidebar(false)
    renderer.on("resize", listen)
    await app.mockInput.typeText("draft")
    expect(app.captureCharFrame()).not.toContain("终端告警")
    setSidebar(true)
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain(`窗口监听 ${limit + 1} 个，上限 ${limit}`)
    expect(getLogs().some((entry) => entry.type === "warn" && String(entry.args[0]).includes("resize"))).toBe(true)
    renderer.on("resize", listen)
    await app.flush()
    expect(app.captureCharFrame()).toContain(`窗口监听 ${limit + 2} 个，上限 ${limit}`)

    renderer.off("resize", listen)
    renderer.off("resize", listen)
    await app.flush()
    expect(app.captureCharFrame()).not.toContain("终端告警")
    renderer.on("resize", listen)
    await app.mockInput.typeText(" kept")
    await app.flush()
    expect(app.captureCharFrame()).toContain("终端告警")
    expect(app.captureCharFrame()).toContain("draft kept")
  } finally {
    destroyFrame()
  }
  expect(process.emitWarning).toBe(original)
})

test("其他事件、其他 emitter 和常规告警沿用进程原有的输出", async () => {
  const app = await mountFrame(() => <text>test</text>, { width: 24, height: 4 })
  const renderer = app.renderer
  const downstream = spyOn(process, "emitWarning").mockImplementation(() => {})
  try {
    captureResizeWarnings(renderer)
    const listen = () => {}
    const other = new EventEmitter().setMaxListeners(1)
    other.on("resize", listen).on("resize", listen)
    renderer.setMaxListeners(1).on("different", listen).on("different", listen)
    process.emitWarning("test notice", { code: "NOTICE" })
    expect(downstream).toHaveBeenCalledTimes(3)
    expect(downstream).toHaveBeenCalledWith(expect.objectContaining({ emitter: other, type: "resize" }))
    expect(downstream).toHaveBeenCalledWith(expect.objectContaining({ emitter: renderer, type: "different" }))
    expect(downstream).toHaveBeenCalledWith("test notice", { code: "NOTICE" })
  } finally {
    destroyFrame()
    downstream.mockRestore()
  }
})
