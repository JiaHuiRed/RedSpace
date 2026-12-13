import { beforeEach, expect, mock, test } from "bun:test"
import { EventEmitter } from "node:events"
import type { BrowserWindow, MessageBoxOptions } from "electron"
import { rendererEntry, rendererPage } from "./renderer-url"
import { createRecoveryDialog } from "./window-recovery"

const quit = mock()
const relaunch = mock()
const exportLogs = mock(async () => {})
const prompts: { options: MessageBoxOptions; respond: (response: number) => void }[] = []

function open() {
  const win = Object.assign(new EventEmitter(), {
    url: rendererPage(rendererEntry()) + "#code/p/session",
    destroyed: false,
    isDestroyed: () => win.destroyed,
    loadURL: mock(async (_url: string) => {}),
    reload: mock(),
    webContents: Object.assign(new EventEmitter(), {
      getURL: () => win.url,
      isDestroyed: () => win.destroyed,
    }),
  })
  const sampler = { start: mock(), stopAndFlush: mock(() => true) }
  const show = createRecoveryDialog(win as unknown as BrowserWindow, sampler, {
    // Deliberately ignore abort. A late click from the old dialog must still be harmless.
    ask: (options) => new Promise((resolve) => prompts.push({ options, respond: (response) => resolve({ response }) })),
    quit,
    relaunch,
    exportLogs,
    onError: (error) => {
      throw error
    },
  })
  return Object.assign(win, {
    hang: () => void show("hang", "waiting", true),
    crash: () => void show("crash", "report.md", false),
  })
}

beforeEach(() => {
  for (const action of [quit, relaunch, exportLogs]) action.mockClear()
  prompts.length = 0
})

async function click(button: string, index = prompts.length - 1) {
  const { options, respond } = prompts[index]!
  const choice =
    button === "Enter" ? options.defaultId : button === "Esc" ? options.cancelId : options.buttons?.indexOf(button)
  expect(choice).toBeGreaterThanOrEqual(0)
  respond(choice!)
  await Bun.sleep(0)
}

test("an unresponsive window defaults to waiting, not a relaunch that drops unsaved drafts", async () => {
  const win = open()
  win.hang()
  await click("Enter")
  expect(relaunch).not.toHaveBeenCalled()
  expect(quit).not.toHaveBeenCalled()
  expect(win.reload).not.toHaveBeenCalled()
  expect(prompts[0].options.detail).toContain("草稿")
})

test("Enter after a crash reloads only the failed window with its existing route", async () => {
  const win = open()
  const other = open()
  win.crash()
  await click("Enter")
  expect(prompts[0].options.detail).toContain("report.md")
  expect(relaunch).not.toHaveBeenCalled()
  expect(quit).not.toHaveBeenCalled()
  expect(win.reload).toHaveBeenCalledTimes(1)
  expect(other.reload).not.toHaveBeenCalled()
  expect(other.loadURL).not.toHaveBeenCalled()
})

test("Esc on a failed window never quits a healthy window", async () => {
  const win = open()
  win.crash()
  await click("Esc")
  expect(quit).not.toHaveBeenCalled()
  expect(relaunch).not.toHaveBeenCalled()
  expect(win.reload).not.toHaveBeenCalled()
})

test("failed navigation retries the app entry, never an untrusted URL", async () => {
  const win = open()
  win.url = "https://other.invalid/"
  win.crash()
  win.crash()
  expect(prompts).toHaveLength(1)
  await click("Enter")
  expect(win.reload).not.toHaveBeenCalled()
  expect(win.loadURL.mock.calls).toEqual([[rendererPage(rendererEntry())]])
})

test("exporting logs returns to the same dialog, then local reload leaves the service alone", async () => {
  const win = open()
  win.hang()
  await click("导出日志")
  expect(exportLogs).toHaveBeenCalledTimes(1)
  expect(prompts).toHaveLength(2)
  await click("仅重新加载此窗口")
  expect(win.reload).toHaveBeenCalledTimes(1)
  expect(relaunch).not.toHaveBeenCalled()
})

test("a recovered or closed window ignores stale choices, even during confirmation", async () => {
  const win = open()
  win.hang()
  win.emit("responsive")
  await click("Enter")
  expect(relaunch).not.toHaveBeenCalled()
  expect(win.reload).not.toHaveBeenCalled()
  expect(prompts[0].options.signal?.aborted).toBe(true)
  win.crash()
  await click("重启整个应用")
  win.destroyed = true
  win.emit("closed")
  await click("重启整个应用")
  expect(relaunch).not.toHaveBeenCalled()
})

test("a new main document dismisses a stale recovery dialog", async () => {
  const win = open()
  win.crash()
  win.webContents.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false })
  win.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true })
  expect(prompts[0].options.signal?.aborted).toBe(false)
  win.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false })
  await click("Enter")
  expect(win.reload).not.toHaveBeenCalled()
})

test("a crash supersedes a waiting dialog without applying its late response", async () => {
  const win = open()
  win.hang()
  win.crash()
  expect(prompts).toHaveLength(2)
  await click("仅重新加载此窗口", 0)
  expect(win.reload).not.toHaveBeenCalled()
  await click("Enter")
  expect(win.reload).toHaveBeenCalledTimes(1)
})

for (const [label, action] of [
  ["重启整个应用", relaunch],
  ["退出应用", quit],
] as const) {
  test(`${label} requires explicit confirmation with the impact on all windows`, async () => {
    const win = open()
    win.crash()
    await click(label)
    expect(action).not.toHaveBeenCalled()
    expect(prompts.at(-1)?.options.detail).toContain("后台任务")
    await click("Enter")
    expect(action).not.toHaveBeenCalled()
    await click(label)
    await click(label)
    expect(action).toHaveBeenCalledTimes(1)
  })
}
