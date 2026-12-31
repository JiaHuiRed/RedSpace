import { expect, test, type Page } from "@playwright/test"
import { captureVisual } from "../utils/capture-visual"
import { json, mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

const MiB = 1024 * 1024
const stats = {
  fileBytes: 10 * 1024 * MiB,
  walBytes: 96 * MiB,
  pageBytes: 10 * 1024 * MiB,
  freeBytes: 640 * MiB,
  uniqueFiles: 1600,
  references: 2600,
  storedBytes: 4096 * MiB,
  sourceBytes: 6400 * MiB,
}
const preview = {
  token: "scan-1",
  phase: "ready",
  scannedParts: 3000,
  inlineFiles: 200,
  inlineBytes: 2048 * MiB,
  duplicates: 132,
  duplicateBytes: 768 * MiB,
  skippedParts: 0,
  changedParts: 0,
}
async function openStorage(page: Page) {
  await page.goto("/v2.html#code")
  await page.locator('[data-action="open-settings"]').click()
  await page.locator('.gui-v2-settings [data-section="storage"]').click()
  return page.locator('[data-slot="settings-storage"]')
}

test("storage separates disk usage from reusable pages and waits for confirmation", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const actions: string[] = []
  await page.route(
    (url) => url.pathname === "/global/storage",
    (route) => json(route, actions.includes("apply") ? { ...stats, freeBytes: 1536 * MiB } : stats),
  )
  await page.route(
    (url) => url.pathname === "/global/storage/attachments",
    (route) => {
      const { action, token } = route.request().postDataJSON()
      actions.push(action)
      if (action === "scan") return json(route, { ...preview, phase: "scanning", duplicates: 0 })
      if (token !== preview.token) return json(route, {}, 400)
      if (action === "apply") return json(route, { ...preview, phase: "applying" })
      if (actions.includes("apply")) return json(route, { ...preview, phase: "done", changedParts: 156, token: "" })
      return json(route, preview)
    },
  )
  const pane = await openStorage(page)
  await expect(pane).toContainText("640 MiB")
  await expect(pane).toContainText("10.09 GiB")
  expect(actions).toEqual([])
  await pane.locator('[data-action="scan-storage"]').click()
  const apply = pane.locator('[data-action="apply-storage"]')
  await expect(apply).toBeVisible()
  await expect(pane).toContainText("768 MiB")
  expect(actions).toEqual(["scan", "continue"])
  const nav = page.locator(".gui-v2-settings")
  await nav.locator('[data-section="general"]').click()
  await expect(pane).toHaveCount(0)
  await nav.locator('[data-section="storage"]').click()
  await expect(apply).toBeEnabled()
  expect(actions).toEqual(["scan", "continue"])
  await captureVisual(page, info, "storage-preview.png")
  await apply.click()
  await expect(pane.locator('[data-phase="done"]')).toContainText("156")
  await expect(pane).toContainText("1.5 GiB")
  await expect(apply).toHaveCount(0)
  expect(actions).toEqual(["scan", "continue", "apply", "continue"])
})

test("a finished scan expires without polling and closing settings releases a fresh preview", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const actions: string[] = []
  await page.route((url) => url.pathname === "/global/storage", (route) => json(route, stats))
  await page.route((url) => url.pathname === "/global/storage/attachments", (route) => {
    actions.push(route.request().postDataJSON().action)
    return json(route, preview)
  })
  const pane = await openStorage(page)
  const scan = pane.locator('[data-action="scan-storage"]')
  const apply = pane.locator('[data-action="apply-storage"]')
  await scan.click()
  await expect(apply).toBeEnabled()
  await page.locator('.gui-v2-settings [data-section="general"]').click()
  await page.clock.setFixedTime(new Date(Date.now() + 301_000))
  await page.locator('.gui-v2-settings [data-section="storage"]').click()
  await expect(pane.locator('[data-phase="expired"]')).toBeVisible()
  await expect(apply).toHaveCount(0)
  expect(actions).toEqual(["scan"])
  await scan.click()
  await expect(apply).toBeEnabled()
  await page.keyboard.press("Escape")
  await expect.poll(() => actions).toEqual(["scan", "scan", "cancel"])
})

test("storage recovers from an unavailable endpoint and can stop a scan without applying", async ({ page }, info) => {
  await page.setViewportSize({ width: 860, height: 670 })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "en" })))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  let reads = 0
  const actions: string[] = []
  const next = Promise.withResolvers<void>()
  await page.route(
    (url) => url.pathname === "/global/storage",
    (route) => (reads++ ? json(route, stats) : json(route, {}, 404)),
  )
  await page.route(
    (url) => url.pathname === "/global/storage/attachments",
    async (route) => {
      const { action } = route.request().postDataJSON()
      actions.push(action)
      if (action === "cancel") return json(route, { ...preview, phase: "cancelled", token: "" })
      if (action === "continue") await next.promise
      return json(route, { ...preview, phase: "scanning", duplicates: 0 })
    },
  )
  const pane = await openStorage(page)
  await expect(pane).toContainText("Storage data unavailable")
  await pane.locator('[data-action="refresh-storage"]').click()
  await pane.locator('[data-action="scan-storage"]').click()
  await expect.poll(() => actions.length).toBe(2)
  await pane.locator('[data-action="stop-storage"]').click()
  next.resolve()
  await expect(pane.locator('[data-phase="cancelled"]')).toBeVisible()
  await expect(pane.locator('[data-action="apply-storage"]')).toHaveCount(0)
  expect(actions).toEqual(["scan", "continue", "cancel"])
  await captureVisual(page, info, "storage-cancel.png")
})
