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
const compact = {
  ...preview,
  mode: "compact",
  scannedParts: 4100,
  inlineFiles: 3127,
  inlineBytes: 2999114672,
  duplicates: 0,
  duplicateBytes: 0,
  targetFiles: 3127,
  targetParts: 3126,
  estimatedPayloadSavingsBytes: 999478065,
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
  const plan = { ...preview, mode: "duplicates", targetFiles: 165, targetParts: 156, estimatedPayloadSavingsBytes: 1152 * MiB }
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
      if (action === "scan") return json(route, { ...plan, phase: "scanning", duplicates: 0 })
      if (token !== preview.token) return json(route, {}, 400)
      if (action === "apply") return json(route, { ...plan, phase: "applying" })
      if (actions.includes("apply")) return json(route, { ...plan, phase: "done", changedParts: 156, token: "" })
      return json(route, plan)
    },
  )
  const pane = await openStorage(page)
  await expect(pane).toContainText("640 MiB")
  await expect(pane).toContainText("在用 9.38 GiB")
  await expect(pane).toContainText("10.09 GiB")
  await expect(pane.locator(".storage-breakdown, .storage-archive")).toHaveCount(0)
  await expect(pane.getByRole("radio", { name: "仅去重" })).toBeChecked()
  expect(actions).toEqual([])
  await captureVisual(page, info, "storage-initial.png")
  await pane.locator('[data-action="scan-storage"]').click()
  const apply = pane.locator('[data-action="apply-storage"]')
  await expect(apply).toBeVisible()
  await expect(pane).toContainText("768 MiB")
  await expect(pane).toContainText("1.13 GiB")
  await expect(apply).toHaveText("确认去重")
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

test("archive volumes add to total disk while the allocation bar stays on the main database", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const withArchive = {
    ...stats,
    mediaPayloadBytes: 1024 * MiB,
    historyBytes: 512 * MiB,
    mediaBytes: 1536 * MiB,
    historyVolumes: 1,
    mediaVolumes: 2,
    historyEnabled: true,
  }
  await page.route((url) => url.pathname === "/global/storage", (route) => json(route, withArchive))
  const pane = await openStorage(page)
  const overview = pane.locator(".storage-overview")
  await expect(overview.locator(".storage-summary strong")).toHaveText("12.09 GiB")
  await expect(overview.locator(".storage-breakdown")).toContainText("主库 10.09 GiB")
  await expect(overview.locator(".storage-breakdown")).toContainText("历史卷 512 MiB · 1 个卷")
  await expect(overview.locator(".storage-breakdown")).toContainText("媒体卷 1.5 GiB · 2 个卷")
  await expect(overview.locator(".storage-legend")).toContainText("主库附件原件 3 GiB")
  await expect(overview.locator(".storage-archive")).toContainText("历史归档已开启")
  await expect(overview.locator(".storage-archive code")).toHaveCount(0)
  await captureVisual(page, info, "storage-archive.png")
})

test("archive activation stays a quiet CLI hint without an enable button", async ({ page }, info) => {
  await page.setViewportSize({ width: 440, height: 820 })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "en" })))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const archiveOff = {
    ...stats,
    storedBytes: 3072 * MiB,
    mediaPayloadBytes: 0,
    historyBytes: 0,
    mediaBytes: 0,
    historyVolumes: 0,
    mediaVolumes: 0,
    historyEnabled: false,
  }
  await page.route((url) => url.pathname === "/global/storage", (route) => json(route, archiveOff))
  const pane = await openStorage(page)
  const overview = pane.locator(".storage-overview")
  await expect(overview.locator(".storage-summary strong")).toHaveText("10.09 GiB")
  await expect(overview.locator(".storage-breakdown")).toContainText("Main 10.09 GiB")
  await expect(overview.locator(".storage-breakdown")).toContainText("History volumes 0 B · 0 volumes")
  await expect(overview.locator(".storage-breakdown")).toContainText("Media volumes 0 B · 0 volumes")
  await expect(overview.locator(".storage-legend")).toContainText("Shared files in main 3 GiB")
  await expect(overview.locator(".storage-archive")).toContainText("close the app")
  const command = overview.locator(".storage-archive code")
  await expect(command).toHaveText('redspace storage enable --backup "RedSpace-backup.db" --compact')
  expect(await command.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await expect(overview.locator(".storage-archive button")).toHaveCount(0)
  expect(await pane.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await captureVisual(page, info, "storage-archive-off.png")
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

test("compact previews zero duplicates and drops old consent on mode changes", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const calls: unknown[] = []
  let scans = 0
  let changed = false
  await page.route((url) => url.pathname === "/global/storage", (route) =>
    json(route, changed ? { ...stats, freeBytes: 1536 * MiB, storedBytes: 7 * 1024 * MiB } : stats))
  await page.route((url) => url.pathname === "/global/storage/attachments", (route) => {
    const body = route.request().postDataJSON()
    calls.push(body)
    if (body.action === "scan") return json(route, { ...compact, token: `scan-${++scans}` })
    if (body.action === "cancel") return json(route, { ...compact, phase: "cancelled", token: "" })
    if (body.token !== "scan-2") return json(route, {}, 400)
    if (body.action === "apply") return json(route, { ...compact, token: body.token, phase: "applying" })
    changed = true
    return json(route, { ...compact, phase: "done", changedParts: 3125, skippedParts: 1, token: "" })
  })
  const pane = await openStorage(page)
  const scan = pane.locator('[data-action="scan-storage"]')
  const apply = pane.locator('[data-action="apply-storage"]')
  const large = pane.getByRole("radio", { name: "去重并整理大附件" })
  const only = pane.getByRole("radio", { name: "仅去重" })
  await only.press("ArrowRight")
  await expect(large).toBeChecked()
  await expect(pane).toContainText("64 KiB")
  expect(calls).toEqual([])
  await scan.click()
  const ready = pane.locator('[data-phase="ready"]')
  for (const text of ["3,127", "3,126", "953.18 MiB", "未发现重复", "保留", "磁盘"]) await expect(ready).toContainText(text)
  await expect(apply).toHaveText("确认整理")
  await expect(pane.locator(".storage-overview")).toContainText("640 MiB")
  expect(calls).toEqual([{ action: "scan", mode: "compact" }])
  await only.check()
  await expect(apply).toHaveCount(0)
  await expect.poll(() => calls.length).toBe(2)
  await large.check()
  await expect(ready).toHaveCount(0)
  await scan.click()
  await expect(apply).toBeEnabled()
  await page.locator('.gui-v2-settings [data-section="general"]').click()
  await page.locator('.gui-v2-settings [data-section="storage"]').click()
  await expect(large).toBeChecked()
  await expect(apply).toBeInViewport()
  await captureVisual(page, info, "compact-preview.png")
  await apply.click()
  await expect(pane.locator('[data-phase="done"]')).toContainText(/3,125.*跳过 1/)
  await expect(pane.locator(".storage-overview")).toContainText("在用 8.5 GiB")
  await expect(pane.locator(".storage-overview")).toContainText("1.5 GiB")
  await expect(pane.locator(".storage-overview")).toContainText("10.09 GiB")
  await expect(apply).toHaveCount(0)
  expect(calls).toEqual([
    { action: "scan", mode: "compact" }, { action: "cancel", token: "scan-1" },
    { action: "scan", mode: "compact" }, { action: "apply", token: "scan-2" }, { action: "continue", token: "scan-2" },
  ])
})

test("a failed compact batch never reports completion, and empty rescans cannot write", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const calls: string[] = []
  await page.route((url) => url.pathname === "/global/storage", (route) =>
    json(route, calls.includes("apply") ? { ...stats, freeBytes: 800 * MiB } : stats))
  await page.route((url) => url.pathname === "/global/storage/attachments", (route) => {
    const { action } = route.request().postDataJSON()
    calls.push(action)
    if (action === "apply") return json(route, { ...compact, phase: "applying", changedParts: 10 })
    if (action === "continue") return json(route, {}, 500)
    if (calls.length === 1) return json(route, compact)
    return json(route, { ...compact, inlineFiles: 0, inlineBytes: 0, targetFiles: 0, targetParts: 0, estimatedPayloadSavingsBytes: 0 })
  })
  const pane = await openStorage(page)
  await pane.locator('input[value="compact"]').check()
  const scan = pane.locator('[data-action="scan-storage"]')
  const apply = pane.locator('[data-action="apply-storage"]')
  await scan.click()
  await apply.click()
  await expect(pane.getByRole("alert")).toContainText("处理已中止")
  await expect(pane.locator(".storage-overview")).toContainText("800 MiB")
  await expect(pane.locator('[data-phase="done"]')).toHaveCount(0)
  await scan.click()
  await expect(pane.locator('[data-phase="ready"]')).toContainText("没有发现重复附件或符合条件的大附件")
  await expect(apply).toHaveCount(0)
  expect(calls).toEqual(["scan", "apply", "continue", "scan"])
})

test("a service without mode support can only offer its own deduplication preview", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "en" })))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const calls: unknown[] = []
  await page.route((url) => url.pathname === "/global/storage", (route) => json(route, stats))
  await page.route((url) => url.pathname === "/global/storage/attachments", (route) => {
    const body = route.request().postDataJSON()
    calls.push(body)
    // Upgrade the server at the same address without replacing the settings dialog.
    if (calls.length === 3)
      return json(route, { ...preview, mode: "duplicates", targetFiles: 165, targetParts: 156, estimatedPayloadSavingsBytes: 1152 * MiB })
    return json(route, body.action === "scan" ? preview : { ...preview, phase: "done", token: "" })
  })
  const pane = await openStorage(page)
  await pane.locator('input[value="compact"]').check()
  await pane.locator('[data-action="scan-storage"]').click()
  await expect(pane).toContainText("only supports deduplication")
  await expect(pane.locator('input[value="compact"]')).toHaveCount(0)
  await expect(pane).toContainText("768 MiB")
  await expect(pane).not.toContainText("Estimated")
  const apply = pane.locator('[data-action="apply-storage"]')
  await expect(apply).toHaveText("Confirm deduplication")
  await apply.click()
  await expect(pane.locator('[data-phase="done"]')).toBeVisible()
  await pane.locator('[data-action="scan-storage"]').click()
  await expect(apply).toBeEnabled()
  await expect(pane.locator('input[value="duplicates"]')).toBeChecked()
  await expect(pane.locator('input[value="compact"]')).toBeEnabled()
  expect(calls).toEqual([{ action: "scan", mode: "compact" }, { action: "apply", token: preview.token }, { action: "scan" }])
})

test("returning to storage waits for the previous scan to release the server's single preview", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const calls: string[] = []
  const first = Promise.withResolvers<void>()
  await page.route((url) => url.pathname === "/global/storage", (route) => json(route, stats))
  await page.route((url) => url.pathname === "/global/storage/attachments", async (route) => {
    const { action } = route.request().postDataJSON()
    calls.push(action)
    if (action === "cancel") return json(route, { ...compact, token: "", phase: "cancelled" })
    if (calls.length === 1) await first.promise
    return json(route, { ...compact, token: `scan-${calls.length}` })
  })
  const pane = await openStorage(page)
  const scan = pane.locator('[data-action="scan-storage"]')
  await pane.locator('input[value="compact"]').check()
  await scan.click()
  await expect.poll(() => calls.length).toBe(1)
  await page.locator('.gui-v2-settings [data-section="general"]').click()
  await page.locator('.gui-v2-settings [data-section="storage"]').click()
  await expect(pane.locator('[data-action="stop-storage"]')).toBeDisabled()
  first.resolve()
  await scan.click()
  await expect(pane.locator('[data-action="apply-storage"]')).toBeEnabled()
  expect(calls).toEqual(["scan", "cancel", "scan"])
})

test("a narrow compact preview stops after the current write on stop or navigation", async ({ page }, info) => {
  await page.setViewportSize({ width: 440, height: 820 })
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await page.addInitScript(() => {
    localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "en" }))
    const wallpaper = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="480" height="840"><rect width="100%" height="100%" fill="#483465"/></svg>')
    localStorage.setItem("RedCode.media.dat:settings.media.v1", JSON.stringify({ chatBackground: wallpaper, wallpaperDim: 16 }))
  })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const calls: string[] = []
  let next = Promise.withResolvers<void>()
  await page.route((url) => url.pathname === "/global/storage", (route) =>
    json(route, calls.length === 6 ? { ...stats, freeBytes: 700 * MiB } : stats))
  await page.route((url) => url.pathname === "/global/storage/attachments", async (route) => {
    const { action } = route.request().postDataJSON()
    calls.push(action)
    if (action === "scan") return json(route, compact)
    if (action === "cancel") return json(route, { ...compact, phase: "cancelled", token: "", changedParts: 17 })
    if (action === "apply") await next.promise
    return json(route, { ...compact, phase: "applying", changedParts: 17 })
  })
  const pane = await openStorage(page)
  await pane.locator('input[value="compact"]').check()
  const scan = pane.locator('[data-action="scan-storage"]')
  const apply = pane.locator('[data-action="apply-storage"]')
  await scan.click()
  await expect(apply).toBeInViewport()
  await expect(pane).toContainText("953.18 MiB")
  await expect(pane).toContainText("No duplicates")
  expect(await pane.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await captureVisual(page, info, "compact-narrow.png")
  await apply.click()
  await expect(pane.locator('input[value="duplicates"]')).toBeDisabled()
  await pane.locator('[data-action="stop-storage"]').click()
  next.resolve()
  await expect(pane.locator('[data-phase="cancelled"]')).toContainText("17")
  await expect(apply).toHaveCount(0)
  next = Promise.withResolvers<void>()
  await scan.click()
  await apply.click()
  await expect.poll(() => calls.length).toBe(5)
  await page.locator('.gui-v2-settings [data-section="general"]').click()
  await expect(pane).toHaveCount(0)
  await page.locator('.gui-v2-settings [data-section="storage"]').click()
  await expect(pane.locator('[data-action="stop-storage"]')).toBeDisabled()
  next.resolve()
  await expect.poll(() => calls).toEqual(["scan", "apply", "cancel", "scan", "apply", "cancel"])
  await expect(pane.locator(".storage-overview")).toContainText("700 MiB")
  await expect(apply).toHaveCount(0)
})
