import { expect, test } from "@playwright/test"
import type { ComputerBridge, ComputerPrompt } from "@redcode-ai/core/computer-use"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test("desktop consent explains visible controls and actions that always need approval", async ({
  page,
  locale,
}, info) => {
  const zh = locale?.startsWith("zh")
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.emulateMedia({ colorScheme: zh ? "dark" : "light", reducedMotion: "reduce" })
  await page.addInitScript((wallpaper) => {
    if (wallpaper) {
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 500"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="#25344f"/><stop offset="1" stop-color="#855d85"/></linearGradient></defs><path fill="url(#g)" d="M0 0h800v500H0z"/></svg>'
      localStorage.setItem(
        "RedCode.media.dat:settings.media.v1",
        JSON.stringify({
          chatBackground: "data:image/svg+xml," + encodeURIComponent(svg),
        }),
      )
    }
    const commands: string[] = []
    const promptAnswers: [number, number | null][] = []
    let samples = 0
    let confirming = false
    let promptListener: ((prompt: ComputerPrompt | undefined) => void) | undefined
    const computerUse: ComputerBridge = {
      subscribe: () => () => {},
      subscribePrompt: (listener) => {
        promptListener = listener
        return () => {
          promptListener = undefined
        }
      },
      answerPrompt: (id, answer) => {
        promptAnswers.push([id, answer ?? null])
      },
      command: async ({ type, sessionID }) => {
        if (type === "preview") {
          // Local canvas fixture. No real desktop data or external resources.
          const canvas = document.createElement("canvas")
          canvas.width = 640
          canvas.height = 320
          const ctx = canvas.getContext("2d")!
          ctx.fillStyle = "#f8fafc"
          ctx.fillRect(0, 0, 640, 320)
          ctx.fillStyle = "#e5edf8"
          ctx.fillRect(0, 0, 640, 44)
          ctx.fillStyle = "#24334d"
          ctx.font = "18px sans-serif"
          ctx.fillText(wallpaper ? "研究笔记.txt  ·  记事本" : "Research notes.txt  ·  Notes", 22, 29)
          ctx.fillText(wallpaper ? "本周计划" : "This week", 25, 92)
          ctx.fillText(wallpaper ? "1.  整理照片素材" : "1.  Organize photos", 25, 140)
          ctx.fillText(wallpaper ? "2.  核对设计稿" : "2.  Review mockups", 25, 185)
          samples++
          return {
            state: { sessionID, label: "Notes", mode: "redmind", phase: "active" },
            preview: {
              width: 640,
              height: 320,
              data: canvas.toDataURL("image/png").split(",")[1]!,
              capture: "wgc",
              point: { x: 0.183, y: 0.558, pending: confirming, guide: confirming ? undefined : true, sequence: 1 },
            },
          }
        }
        commands.push(type)
        if (type === "close") return { state: { phase: "off" } }
        const target = { sessionID, shortcut: "Ctrl+Alt+F10" }
        if (type === "start" || type === "pause" || type === "resume")
          return {
            state: { ...target, label: "Notes", mode: "redmind", phase: type === "pause" ? "paused" : "active" },
          }
        return {
          state: { ...target, phase: "setup" },
          choices:
            type === "apps"
              ? ["Editor", "Calculator", "Explorer", "Music", "Calendar", "Photos", "Mail"].map((label) => ({
                  id: label,
                  label,
                }))
              : [
                  { id: "notes", label: "Notes" },
                  { id: "draft", label: "Research draft — Notes from the December design review" },
                ],
        }
      },
    }
    Object.assign(window, {
      computerUse,
      commands,
      previewSamples: () => samples,
      promptAnswers,
      showPrompt: (prompt: ComputerPrompt) => {
        confirming = true
        promptListener?.(prompt)
      },
      dismissPrompt: () => promptListener?.(undefined),
    })
  }, !!zh)
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route("**/verify-v2-host.html", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<div id="root"></div><script type="module" src="/e2e/smoke/gui-v2-host.fixture.tsx"></script>',
    }),
  )
  await page.goto(`/verify-v2-host.html#code/${fixture.project.id}/${fixture.sourceID}`)
  const calls = () => page.evaluate(() => (window as Window & { commands?: string[] }).commands)
  const entry = page.locator('[data-action="computer-open"]')
  const accessory = page.locator('[data-action="computer-use"]')
  await expect(entry).toHaveCount(0)
  await expect(accessory).toBeVisible()
  const dialog = page.getByRole("dialog", { name: zh ? "电脑操作" : "Computer use" })
  await expect(dialog).toBeHidden()
  expect(await calls()).toEqual([])
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL) await page.screenshot({ path: info.outputPath("entry.png") })
  await page.keyboard.press("ControlOrMeta+Shift+u")
  await expect(dialog).toContainText(zh ? "实验功能 · 1.3" : "Experimental · 1.3")
  await expect(dialog).toContainText(
    zh
      ? "可见控件的名称可能发送给所选模型并保存在会话历史中"
      : "names of visible controls may be sent to the selected model and saved in chat history",
  )
  await expect(dialog).toContainText(
    zh
      ? "敏感操作、Enter、选择文本、双击和右键单击仍需逐次确认"
      : "Sensitive actions, Enter, text selection, double-clicks and right-clicks still need individual approval",
  )
  await expect(dialog).toContainText(
    zh
      ? "暂停、切换模式或开始新的用户轮次后，此许可失效"
      : "This permission ends when you pause, switch modes or start a new turn",
  )
  const start = dialog.locator('[data-action="computer-start"]')
  await expect(start).toBeDisabled()
  await dialog.getByRole("radio", { name: "Editor" }).check()
  await expect(start).toBeDisabled()
  await dialog.getByRole("radio", { name: "Notes", exact: true }).check()
  await expect(start).toBeEnabled()
  expect(await calls()).toEqual(["apps", "windows"])
  await expect(start).toBeInViewport()
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL) await page.screenshot({ path: info.outputPath("consent.png") })
  await dialog.locator('[data-action="computer-dismiss"]').click()
  await expect(dialog).toBeHidden()
  await page.setViewportSize({ width: 790, height: 540 })
  await accessory.click()
  await expect(start).toBeDisabled()
  await dialog.getByRole("radio", { name: "Editor" }).check()
  await dialog.getByRole("radio", { name: /Research draft/ }).check()
  await expect(dialog.locator("footer")).toContainText("Research draft")
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  await start.scrollIntoViewIfNeeded()
  await expect(start).toBeInViewport()
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL) await page.screenshot({ path: info.outputPath("narrow.png") })
  await start.click()
  await expect(dialog).toBeHidden()
  await expect(entry).toBeHidden()

  const showPrompt = (value: ComputerPrompt) =>
    page.evaluate((prompt) => {
      const host: Window & { showPrompt?: (value: ComputerPrompt) => void } = window
      if (!host.showPrompt) throw new Error("Computer prompt fixture is missing")
      host.showPrompt(prompt)
    }, value)
  await page.setViewportSize({ width: 1280, height: 800 })
  const samples = () =>
    page.evaluate(() => {
      const host: Window & { previewSamples?: () => number } = window
      if (!host.previewSamples) throw new Error("Computer preview fixture is missing")
      return host.previewSamples()
    })
  expect(await samples()).toBe(0)
  await page.keyboard.press("ControlOrMeta+Shift+u")
  await dialog.locator('[data-action="computer-preview"]').click()
  await expect(dialog.locator(".computer-screen img")).toBeVisible()
  await expect(dialog.locator(".computer-pointer")).toBeVisible()
  await expect(dialog.locator("figcaption")).toContainText(zh ? "本页匹配位置" : "Match on this page")
  await expect(dialog.locator("figcaption")).toContainText("WGC")
  await expect(dialog.locator('[data-action="computer-pause"]')).toBeInViewport()
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL) await page.screenshot({ path: info.outputPath("preview.png") })
  await dialog.locator('[data-action="computer-dismiss"]').click()
  await expect(dialog.locator(".computer-screen img")).toHaveCount(0)
  expect(await samples()).toBeGreaterThan(0)
  await showPrompt({
    id: 1,
    message:
      "允许一次后台操作？\n窗口　Notes\n控件　Button 发送\n左键单击　(745, 961) / 1488 × 806\n模型说明　点击发送按钮",
    options: ["仅允许这一次", "拒绝"],
  })
  const prompt = page.locator(".computer-prompt-dialog")
  await expect(prompt).toBeVisible()
  await expect(prompt).toContainText(zh ? "需要授权" : "Approval required")
  await expect(prompt).toContainText("允许一次后台操作？")
  await expect(prompt).toContainText("点击发送按钮")
  const option = prompt.locator('[data-action="computer-prompt-option"]')
  await expect(option.locator("span")).toHaveText(["拒绝", "仅允许这一次"])
  await expect(option.first()).toBeFocused()
  await expect(option.first()).toHaveAttribute("aria-keyshortcuts", "Escape")
  await expect(option.nth(1)).toHaveAttribute("aria-keyshortcuts", "Control+Enter")
  await expect(option.nth(1).locator("kbd")).toHaveText("Ctrl+Enter")
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL) await page.screenshot({ path: info.outputPath("prompt.png") })
  await option.first().dispatchEvent("keydown", { key: "Enter", ctrlKey: true, isComposing: true })
  await expect(prompt).toBeVisible()
  await page.keyboard.down("Control")
  await page.keyboard.down("Enter")
  await expect(prompt).toBeHidden()

  const firstLine =
    "本轮允许此输入框：后续普通单击、输入和左右移动光标（含 Home / End）不再询问。敏感操作和回车仍需确认。暂停即撤销。"
  const editPrompt = (id: number) =>
    showPrompt({
      id,
      message: `${firstLine}\n窗口　Notes\n控件　Edit 研究笔记\n左键单击　(740, 410) / 1488 × 806\n模型说明　将光标放进笔记输入框`,
      options: ["仅允许这一次", "拒绝", "本轮允许此输入框"],
    })
  await editPrompt(2)
  await expect(prompt.locator(".computer-prompt-question")).toHaveText(firstLine)
  await expect(option.locator("span")).toHaveText(["拒绝", "仅允许这一次", "本轮允许此输入框"])
  await expect(option.first()).toBeFocused()
  await page.keyboard.down("Enter")
  await page.keyboard.up("Enter")
  await page.keyboard.up("Control")
  await expect(prompt).toBeVisible()
  await expect(option.nth(1)).toHaveAttribute("data-tone", "primary")
  await prompt.locator('[data-action="computer-preview"]').click()
  await expect(prompt.locator(".computer-screen img")).toBeVisible()
  await expect(prompt.locator(".computer-pointer")).toHaveAttribute("data-pending", "true")
  await expect(prompt.locator("figcaption")).toContainText(zh ? "计划落点" : "Proposed target")
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL) await page.screenshot({ path: info.outputPath("edit-prompt.png") })
  await page.setViewportSize({ width: 320, height: 540 })
  expect(await prompt.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  for (const choice of await option.all()) await expect(choice).toBeInViewport({ ratio: 1 })
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL) await page.screenshot({ path: info.outputPath("edit-prompt-narrow.png") })
  await option.first().focus()
  await page.keyboard.press("Enter")
  await expect(prompt).toBeHidden()
  await editPrompt(3)
  await option.nth(2).click()
  await expect(prompt).toBeHidden()
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.locator('[data-action="open-settings"]').click()
  await page.locator('[data-section="keys"]').click()
  await page.locator('[data-keybind="v2.prompt.send"] select').selectOption("mod+enter")
  await page.keyboard.press("Escape")
  await editPrompt(4)
  await expect(option.nth(1).locator("kbd")).toHaveText("Ctrl+Alt+Enter")
  await option.nth(2).focus()
  await page.keyboard.press("Control+Enter")
  await page.keyboard.press("Control+Shift+Enter")
  await expect(prompt).toBeVisible()
  await page.keyboard.press("Control+Alt+Enter")
  await expect(prompt).toBeHidden()
  await editPrompt(5)
  await page.keyboard.press("Escape")
  await expect(prompt).toBeHidden()
  expect(await page.evaluate(() => (window as Window & { promptAnswers?: unknown }).promptAnswers)).toEqual([
    [1, 0],
    [2, 1],
    [3, 2],
    [4, 0],
    [5, null],
  ])

  await showPrompt({ id: 6, message: "Allow?", options: ["Allow", "Deny"] })
  await expect(prompt).toBeVisible()
  await page.keyboard.press("Control+Alt+Enter")
  await expect(prompt).toBeVisible()
  await page.evaluate(() => {
    ;(window as Window & { dismissPrompt?: () => void }).dismissPrompt?.()
  })
  await expect(prompt).toBeHidden()
  await page.setViewportSize({ width: 790, height: 540 })
  await page.locator('[data-action="computer-pause"]').click()
  await page.locator('[data-action="computer-manage"]').click()
  await dialog.locator('[data-action="computer-resume"]').click()
  await page.locator('[data-action="computer-manage"]').click()
  await dialog.locator('[data-action="computer-end"]').click()
  await dialog.locator('[data-action="computer-close"]').click()
  await expect(accessory).toBeVisible()
  expect(await calls()).toEqual(["apps", "windows", "close", "apps", "windows", "start", "pause", "resume", "close"])
})

test("computer history localizes actions and hides control names, search terms and selected text", async ({
  page,
  locale,
}) => {
  const zh = locale?.startsWith("zh")
  const [user, response] = structuredClone(fixture.messages[fixture.sourceID]!)
  const actions = [
    ["observe", { controls: 3 }, zh ? "查看窗口 · 3 个控件" : "Observe window · 3 controls"],
    [
      "click",
      { variant: "double", element: 2, point: { x: 50, y: 175 }, role: "ListItem" },
      zh ? "双击 · 控件 #2 · (50, 175) / 999 · 列表项" : "Double-click · Control #2 · (50, 175) / 999 · List item",
    ],
    ["click", { variant: "right", point: { x: 24, y: 136 } }, zh ? "右键单击 · (24, 136)" : "Right-click · (24, 136)"],
    ["key", { key: "Ctrl+A" }, zh ? "全选 · Ctrl+A" : "Select all · Ctrl+A"],
    ["key", { key: "Shift+ArrowLeft" }, zh ? "向左扩选 · Shift+ArrowLeft" : "Extend selection left · Shift+ArrowLeft"],
    [
      "key",
      { key: "Shift+ArrowRight" },
      zh ? "向右扩选 · Shift+ArrowRight" : "Extend selection right · Shift+ArrowRight",
    ],
  ] as const
  response!.parts = actions.map(([action, fields], i) => ({
    type: "tool",
    id: "prt_action_" + i,
    messageID: response!.info.id,
    sessionID: fixture.sourceID,
    callID: "call_" + i,
    tool: "computer_" + action,
    state: {
      status: "completed",
      title: "private-title",
      input: action === "observe" ? { controls: true, find: "private-query" } : { purpose: "private-purpose" },
      output: "private-name private-selection",
      metadata: {
        computer: {
          version: 1,
          action,
          ...fields,
          mode: "auto",
          elapsedMs: 1,
          samples: 1,
          bytes: 0,
          approval: i ? "approved" : "none",
          outcome: i ? "changed" : "observed",
        },
      },
      time: { start: 1, end: 2 },
    },
  }))
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: [user!, response!] }) })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  await page.locator('[data-slot="raw-messages"]').click()
  const raw = page.locator('[data-slot="raw-message"]').filter({ hasText: response!.info.id })
  await raw.locator("summary").click()
  await expect(raw.locator("pre")).toContainText('"redacted": true')
  await expect(raw.locator("pre")).not.toContainText("private-")
  await page.locator('[data-action="collapse-capsules"]').click()
  await page.locator('[data-action="toggle-tool-group"]').click()
  for (const [i, [, , expected]] of actions.entries()) {
    const card = page.locator(`[data-part-id="prt_action_${i}"]`)
    await card.locator(".session-reader-toggle").click()
    await expect(card.locator('[data-slot="computer-record"]')).toContainText(expected)
    await expect(card).not.toContainText("private-")
  }
})

test("desktop history marks the matching earlier screenshot and only reads images on request", async ({
  page,
}, info) => {
  const [user, response] = structuredClone(fixture.messages[fixture.sourceID]!)
  user!.parts[0]!.text = "Enable line numbers."
  const sessionID = fixture.sourceID
  const step = (action: "observe" | "click") => {
    const id = "prt_" + action
    const messageID = "msg_" + action
    const first = action === "observe"
    const created = first ? 1700010001000 : 1700010002000
    const computer = {
      version: 1,
      action,
      mode: "auto",
      elapsedMs: 326,
      samples: 2,
      bytes: 23552,
      afterID: action,
      ...(first
        ? { approval: "none", outcome: "observed" }
        : {
            approval: "auto",
            outcome: "verified",
            beforeID: "observe",
            role: "CheckBox",
            point: { x: 125, y: 667 },
          }),
    }
    const file = {
      sessionID,
      messageID,
      id: id + "_image",
      type: "file",
      mime: "image/png",
      url: "redcode-attachment:0",
    }
    return {
      info: {
        ...response!.info,
        id: messageID,
        time: { created, completed: created + 600 },
        finish: first ? "tool-calls" : "stop",
      },
      parts: [
        {
          sessionID,
          messageID,
          id,
          type: "tool",
          callID: id,
          tool: "computer_" + action,
          state: {
            status: "completed",
            title: "private-title",
            output: "private-output",
            input: { purpose: "private-purpose" },
            metadata: { computer },
            time: { start: created, end: created + 326 },
            attachments: [file],
          },
        },
      ],
    }
  }
  const items = [user!, step("observe"), step("click")]
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items }) })
  const images = await page.evaluate(() =>
    [false, true].map((checked) => {
      const canvas = document.createElement("canvas")
      canvas.width = 320
      canvas.height = 144
      const ctx = canvas.getContext("2d")!
      ctx.fillStyle = "#eef0f6"
      ctx.fillRect(0, 0, 320, 144)
      ctx.fillStyle = "#28354c"
      ctx.font = "bold 17px sans-serif"
      ctx.fillText("Editor preferences", 30, 42)
      ctx.strokeRect(30, 86, 20, 20)
      if (checked) ctx.fillRect(33, 89, 14, 14)
      ctx.font = "15px sans-serif"
      ctx.fillText("Show line numbers", 62, 102)
      return canvas.toDataURL().split(",")[1]!
    }),
  )
  const reads: string[] = []
  await page.route(
    (url) => url.pathname.endsWith("/attachment/0"),
    (route) => {
      const url = new URL(route.request().url())
      reads.push([route.request().method(), url.pathname, url.searchParams.get("variant")].join(" "))
      return route.fulfill({
        contentType: "image/png",
        headers: { "access-control-allow-origin": "*" },
        body: Buffer.from(images[url.pathname.includes("prt_observe") ? 0 : 1]!, "base64"),
      })
    },
  )

  await page.setViewportSize({ width: 1640, height: 980 })
  await page.goto(`/v2.html#code/${fixture.project.id}/${sessionID}`)
  const card = page.locator('[data-part-id="prt_click"]')
  await page.locator('[data-slot="raw-messages"]').click()
  const raw = page.locator('[data-slot="raw-message"]').filter({ hasText: "msg_click" })
  await raw.locator("summary").click()
  await expect(raw.locator("pre")).toContainText('"redacted": true')
  await expect(raw.locator("pre")).not.toContainText("private-")
  await page.locator('[data-action="collapse-capsules"]').click()
  await card.locator(".session-reader-toggle").click()
  await expect(card).toContainText("Auto")
  await expect(card).not.toContainText("private-")
  expect(reads).toHaveLength(0)
  const toggle = card.locator('[data-action="computer-screenshots"]')
  await toggle.click()
  const previews = card.locator('[data-slot="attachment-preview"]')
  await expect(previews).toHaveCount(2)
  await expect(previews.first()).toBeVisible()
  expect(reads.sort()).toEqual(
    ["click", "observe"].map(
      (action) => `GET /session/${sessionID}/message/msg_${action}/part/prt_${action}/attachment/0 thumbnail`,
    ),
  )
  for (const width of [1640, 790]) {
    await page.setViewportSize({ width, height: 980 })
    const target = card.locator('[data-slot="computer-target"]')
    await expect(target).toHaveCount(1)
    await target.scrollIntoViewIfNeeded()
    const image = (await previews.first().boundingBox())!
    const marker = (await target.boundingBox())!
    expect(Math.abs(marker.x + marker.width / 2 - (image.x + (image.width * 125) / 999))).toBeLessThan(2)
    expect(Math.abs(marker.y + marker.height / 2 - (image.y + (image.height * 667) / 999))).toBeLessThan(2)
    if (process.env.REDCODE_E2E_CAPTURE_VISUAL) await page.screenshot({ path: info.outputPath(`history-${width}.png`) })
  }
  await toggle.click()
  await expect(previews).toHaveCount(0)
  expect(reads).toHaveLength(2)
})
