import { expect, test } from "bun:test"
import { activeTrigger, replaceTrigger } from "./composer-triggers"

test("a leading slash opens the command list until the first argument", () => {
  expect(activeTrigger("/", 1)).toEqual({ kind: "command", query: "", start: 0, end: 1 })
  expect(activeTrigger("/init", 5)).toEqual({ kind: "command", query: "init", start: 0, end: 5 })
  // 一旦开始写参数或换成多行，就不再是命令补全。
  expect(activeTrigger("/init --minimal", 15)).toBeUndefined()
  expect(activeTrigger("/init\nmore", 10)).toBeUndefined()
  // 斜杠出现在中间只是普通文本。
  expect(activeTrigger("see /init", 9)).toBeUndefined()
})

test("an at-sign opens mentions only at a word start", () => {
  expect(activeTrigger("@sr", 3)).toEqual({ kind: "mention", query: "sr", start: 0, end: 3 })
  expect(activeTrigger("look at @src/app.ts", 19)).toEqual({
    kind: "mention",
    query: "src/app.ts",
    start: 8,
    end: 19,
  })
  // 邮箱和紧贴文字的 @ 不触发。
  expect(activeTrigger("red@example.com", 15)).toBeUndefined()
  expect(activeTrigger("@src file", 5)).toBeUndefined()
})

test("picking a candidate replaces only the trigger text", () => {
  const command = activeTrigger("/ini", 4)!
  expect(replaceTrigger("/ini", command, "init")).toEqual({ value: "/init ", caret: 6 })

  const mention = activeTrigger("fix @src/ap later", 11)!
  expect(replaceTrigger("fix @src/ap later", mention, "@src/app.ts")).toEqual({
    value: "fix @src/app.ts later",
    caret: 15,
  })
})
