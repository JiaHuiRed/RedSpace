import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

// 261203 Red 删除 MCP 全局配置项：确认层必须 push 到 Settings 对话框之上。
// 取消后 Settings 面板与 MCP 表仍在、且不发 DELETE；确认才按名称删除。

const entry = { type: "remote" as const, url: "https://example.invalid/mcp", enabled: true }

test("MCP delete confirms inside Settings and only removes on confirm", async ({ page }) => {
  await page.addInitScript((directory) => {
    localStorage.setItem(
      "RedCode.global.dat:server",
      JSON.stringify({
        projects: { local: [{ worktree: directory, expanded: true }] },
      }),
    )
  }, fixture.directory)
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: [] }) })

  const removed: string[] = []
  const serverPort = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
  await page.route((url) => url.port === serverPort, async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === "/global/config" && route.request().method() === "GET") {
      return route.fulfill({ json: { mcp: { smoke: entry } } })
    }
    if (url.pathname.startsWith("/mcp/") && route.request().method() === "DELETE") {
      removed.push(url.pathname.slice("/mcp/".length))
      return route.fulfill({ json: true })
    }
    return route.fallback()
  })

  await page.goto("/v1")
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  await page.getByRole("button", { name: "MCP", exact: true }).click()

  const panel = page.getByRole("region", { name: "MCP" })
  await expect(panel.getByText("smoke", { exact: true })).toBeVisible()

  const removeButton = panel.getByRole("button", { name: "Delete global config entry", exact: true })
  await removeButton.click()
  const confirmation = page.getByRole("dialog").last()
  await expect(confirmation.getByText("Delete the global config entry for smoke?", { exact: true })).toBeVisible()

  await confirmation.getByRole("button", { name: "Cancel", exact: true }).click()
  await expect(page.getByText("Delete the global config entry for smoke?", { exact: true })).toHaveCount(0)
  expect(removed).toEqual([])
  await expect(panel.getByText("smoke", { exact: true })).toBeVisible()

  await removeButton.click()
  const deletion = page.waitForRequest(
    (request) => request.method() === "DELETE" && new URL(request.url()).pathname === "/mcp/smoke",
  )
  await page
    .getByRole("dialog")
    .last()
    .getByRole("button", { name: "Delete global config entry", exact: true })
    .click()
  await deletion
  expect(removed).toEqual(["smoke"])
  await expect(page.getByText("MCP server removed", { exact: true })).toBeVisible()
})
