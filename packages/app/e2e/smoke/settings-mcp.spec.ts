import { expect, test } from "@playwright/test"
import { json, mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

// 261203 Red 删除 MCP 全局配置项：V1 的对话框确认随 V1 退役，现行入口是
// V2 工程设置页的行内二次确认。第一次点击只进入确认态、不发 DELETE；关闭设置
// 等同取消，重新打开后确认态复位且条目仍在；二次确认才按名称删除，列表随全局配置重读移除该行。

const PORT = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"

const entry = { type: "remote" as const, url: "https://example.invalid/mcp", enabled: true }

test("MCP delete in settings needs the inline confirmation and only removes on confirm", async ({ page }) => {
  let mcp: Record<string, typeof entry> = { smoke: entry }
  const removals: Array<{ path: string; directory: string | null }> = []

  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: [] }) })
  await page.route(
    (url) => url.port === PORT && url.pathname === "/global/config",
    (route) => json(route, { mcp }),
  )
  await page.route(
    (url) => url.port === PORT && url.pathname === "/mcp/smoke",
    (route) => {
      if (route.request().method() !== "DELETE") return route.fallback()
      const url = new URL(route.request().url())
      removals.push({ path: url.pathname, directory: url.searchParams.get("directory") })
      mcp = {}
      return json(route, true)
    },
  )

  await page.goto(`/v2.html#code/${fixture.project.id}`)
  await page.locator('[data-action="open-settings"]').click()
  await page.locator('[data-section="code"]').click()

  const settings = page.getByRole("dialog", { name: "Settings" })
  const section = settings.locator('[data-slot="settings-code"]')
  await expect(section).toBeVisible()
  const row = section.locator('[data-mcp="smoke"]')
  await expect(row).toContainText("remote")

  // 第一次点击只是进入确认态：行还在，DELETE 一次都没发。
  await row.locator('[data-action="remove-mcp"]').click()
  await expect(row.locator('[data-action="confirm-remove-mcp"]')).toHaveText("Click again to delete")
  expect(removals).toEqual([])
  await expect(row).toBeVisible()

  // 关闭设置即取消：重新打开后确认态复位，条目仍在，仍旧没有 DELETE。
  await page.keyboard.press("Escape")
  await expect(settings).toBeHidden()
  await page.locator('[data-action="open-settings"]').click()
  await page.locator('[data-section="code"]').click()
  await expect(row).toBeVisible()
  await expect(row.locator('[data-action="remove-mcp"]')).toHaveText("Delete")
  expect(removals).toEqual([])

  // 再点一次确认才删除：按名称 DELETE，并带上当前目录；列表随配置重读移除该行。
  await row.locator('[data-action="remove-mcp"]').click()
  await expect(row.locator('[data-action="confirm-remove-mcp"]')).toHaveText("Click again to delete")
  const deletion = page.waitForRequest(
    (request) => request.method() === "DELETE" && new URL(request.url()).pathname === "/mcp/smoke",
  )
  await row.locator('[data-action="confirm-remove-mcp"]').click()
  await deletion
  await expect.poll(() => removals.length).toBe(1)
  expect(removals).toEqual([{ path: "/mcp/smoke", directory: fixture.directory }])
  await expect(row).toHaveCount(0)
  await expect(section).toBeVisible()
})
