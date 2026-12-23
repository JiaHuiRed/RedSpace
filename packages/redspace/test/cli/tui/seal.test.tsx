/** @jsxImportSource @opentui/solid */
import { afterEach, expect, test } from "bun:test"
import { COMPACT_SEAL_TEXT, Seal } from "@tui/component/seal"
import { destroyFrame, renderFrame } from "./lib/transcript"

afterEach(destroyFrame)

test("朱印整帧", async () => {
  const frame = await renderFrame(() => <Seal />, { width: 12, height: 4 })
  expect(frame).toMatchSnapshot()
})

test("朱印紧凑档是 3 列 × 1 行的实心印，与页脚文字同高", async () => {
  const frame = await renderFrame(() => <Seal size="compact" />, { width: 12, height: 4 })
  // 字符帧会裁掉印身右侧的一格背景留白。
  expect(COMPACT_SEAL_TEXT).toHaveLength(3)
  expect(frame.trimEnd()).toBe(">_")
})
