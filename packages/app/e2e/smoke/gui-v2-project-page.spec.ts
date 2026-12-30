import { expect, test } from "@playwright/test"
import type { BrowserCommand, BrowserUpdate, ProjectBrowser } from "@redcode-ai/core/project-browser"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

type Host = Window & { projectBrowser?: ProjectBrowser; previewLog?: BrowserCommand[]; pointTo?: () => void }

test("a desktop project opens from output, yields to dialogs and only appends a draft", async ({ page }) => {
  await page.addInitScript(() => {
    const host = window as Host
    const log: BrowserCommand[] = []
    host.previewLog = log
    let publish: ((event: BrowserUpdate) => void) | undefined
    host.projectBrowser = {
      listen(handler) {
        publish = handler
        return () => {
          publish = undefined
        }
      },
      async send(binding, cmd) {
        log.push(cmd)
        if (cmd.action !== "navigate") return
        const state = {
          url: cmd.url,
          title: "Form",
          loading: false,
          shared: false,
          busy: false,
          back: false,
          forward: false,
          detached: false,
        }
        publish?.({ binding, state })
        host.pointTo = () => publish?.({ binding, state, note: "Inspect #amount" })
      },
    }
  })
  const [user, reply] = fixture.messages[fixture.sourceID]!
  const output = {
    id: "prt_preview",
    sessionID: fixture.sourceID,
    messageID: reply!.info.id,
    type: "tool",
    tool: "bash",
    callID: "call_preview",
    state: {
      status: "completed",
      input: { command: "npm run dev" },
      title: "Local",
      output: "http://localhost:5173/form?token=hidden\nhttp://localhost:6006/",
      time: { start: 1700000001200, end: 1700000001300 },
      metadata: {},
    },
  }
  await mockRedCodeServer(page, {
    ...fixture,
    pageMessages: () => ({ items: [user!, { ...reply!, parts: [output] }] }),
  })
  const submissions: string[] = []
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname
    if (path.endsWith("/prompt_async") || path.endsWith("/permission/per_preview/reply")) submissions.push(path)
  })
  await page.route((url) => url.pathname === "/permission", (route) => route.fulfill({ json: [{
    id: "per_preview", sessionID: fixture.sourceID, permission: "edit", patterns: ["file"], always: [], metadata: {},
  }] }))
  await page.route("**/verify-project.html?*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<div id="root"></div><script type="module" src="/e2e/smoke/gui-v2-host.fixture.tsx"></script>',
    }),
  )
  await page.goto("/verify-project.html?local-media=1#code/" + fixture.project.id + "/" + fixture.sourceID)
  const draft = page.locator(".session-reader-draft").first()
  await draft.fill("Existing draft")
  const warnings: string[] = []
  page.on("console", (message) => {
    if (message.text().includes("computations created outside")) warnings.push(message.text())
  })
  await page.locator('[data-action="rail-browser"]').click()
  const pane = page.locator(".project-page")
  await expect(pane.locator("[data-action=open-project-service]")).toHaveCount(2)
  const log = () => page.evaluate(() => (window as Host).previewLog ?? [])
  expect((await log()).some((step) => step.action === "navigate")).toBe(false)
  await pane.locator("[data-action=open-project-service]").first().click()
  const visible = async () => {
    const last = (await log()).filter((step) => step.action === "bounds").at(-1)
    return !!(last?.action === "bounds" && last.bounds)
  }
  await expect.poll(visible).toBe(true)
  await page.setViewportSize({ width: 1100, height: 730 })
  await expect
    .poll(async () => (await log()).filter((item) => item.action === "bounds" && item.bounds).length)
    .toBeGreaterThan(1)
  const card = page.locator("[data-request-id=per_preview]")
  await expect(card).toBeVisible()
  const toolbar = pane.locator('[data-action="project-share"]')
  const query = page.locator("[data-slot=command-query]")
  await toolbar.press("Escape")
  await toolbar.dispatchEvent("keydown", { key: "P", ctrlKey: true, shiftKey: true, isComposing: true })
  await expect(query).toBeHidden()
  await toolbar.press("Control+Shift+p")
  await expect(query).toBeFocused()
  await expect.poll(visible).toBe(false)
  await query.press("Escape")
  await expect(toolbar).toBeFocused()
  await expect.poll(visible).toBe(true)
  const address = pane.locator(".project-page-address input")
  await address.fill("http://localhost:6006/")
  await address.press("Control+Alt+n")
  await address.press("Alt+ArrowUp")
  await address.dispatchEvent("keydown", { key: "Enter", isComposing: true })
  await expect(address).toBeFocused()
  await expect(address).toHaveValue("http://localhost:6006/")
  await address.press("Escape")
  await expect(address).toHaveValue("http://localhost:5173/form")
  await expect(page).toHaveURL(new RegExp(`#code/${fixture.project.id}/${fixture.sourceID}$`))
  await expect(card).toBeVisible()
  await expect(draft).toHaveValue("Existing draft")
  expect((await log()).filter((step) => step.action === "navigate")).toEqual([
    { action: "navigate", url: "http://localhost:5173/form" },
  ])
  await page.evaluate(() => document.body.appendChild(document.createElement("dialog")).showModal())
  await expect.poll(visible).toBe(false)
  await page.evaluate(() => document.querySelector("dialog[open]")?.remove())
  await expect.poll(visible).toBe(true)
  await page.evaluate(() => (window as Host).pointTo?.())
  await expect(draft).toHaveValue("Existing draft\n\nInspect #amount")
  await page.locator('[data-action="rail-browser"]').click()
  await expect(pane).toHaveCount(0)
  expect((await log()).some((step) => step.action === "hide")).toBe(true)
  expect((await log()).some((step) => step.action === "destroy")).toBe(false)
  await page.locator('[data-action="rail-browser"]').click()
  await expect.poll(visible).toBe(true)
  expect((await log()).filter((step) => step.action === "navigate")).toHaveLength(1)
  await pane.locator('[data-action="close-side-pane"]').click()
  await expect(pane).toHaveCount(0)
  expect((await log()).some((step) => step.action === "destroy")).toBe(true)
  expect(submissions).toEqual([])
  expect(warnings).toEqual([])
})
