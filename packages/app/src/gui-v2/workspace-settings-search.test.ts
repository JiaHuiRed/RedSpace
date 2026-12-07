import { expect, test } from "bun:test"
import { findSettings } from "./workspace-settings-search"

const entries = [
  { section: "keys", pane: "快捷键", title: "快捷键", aliases: "keyboard" },
  { section: "keys", pane: "快捷键", title: "发送消息", aliases: "enter send keyboard", row: true },
  { section: "appearance", pane: "外观", title: "聊天背景", aliases: "壁纸 wallpaper", row: true },
  { section: "appearance", pane: "外观", title: "首页背景", aliases: "壁纸 wallpaper", row: true },
] as const

test("finds settings pages and individual rows by title or localized aliases", () => {
  expect(findSettings(" 快捷键 ", entries).map((entry) => entry.title)).toEqual(["快捷键", "发送消息"])
  expect(findSettings("ＳＥＮＤ enter", entries).map((entry) => entry.title)).toEqual(["发送消息"])
  expect(findSettings("外观 壁纸", entries).map((entry) => entry.title)).toEqual(["聊天背景", "首页背景"])
  expect(findSettings("   ", entries)).toEqual([])
  expect(findSettings("zebra", entries)).toEqual([])
})
