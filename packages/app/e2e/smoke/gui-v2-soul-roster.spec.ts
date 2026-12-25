import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test("home drafts keep their selected Souls while sharing the connection roster", async ({ page }, info) => {
  await page.setViewportSize({ width: 1366, height: 768 })
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const workspaces = [
    { ...fixture.project, id: "soul_audit_a", name: "青竹工作区", worktree: "C:/Projects/AuditAlpha" },
    { ...fixture.project, id: "soul_audit_b", name: "镜湖工作区", worktree: "C:/Projects/AuditBeta" },
  ]
  const calls = { souls: 0, companions: 0 }
  await page.route((url) => url.pathname === "/project", (route) => route.fulfill({ json: workspaces }))
  await page.route((url) => url.pathname === "/soul", (route) => {
    calls.souls++
    return route.fulfill({ json: [
      { id: "bamboo", name: "Bamboo", displayName: "青竹", commitPrefix: "Bamboo" },
      { id: "lake", name: "Lake", displayName: "镜湖", commitPrefix: "Lake" },
    ] })
  })
  await page.route((url) => url.pathname === "/companion", (route) => {
    calls.companions++
    return route.fulfill({ json: [] })
  })
  await page.goto("/v2.html")
  const project = page.locator("[data-home-project]")
  const soul = page.locator(".workbench-home-context [data-action=choose-soul]")
  await expect(project).toContainText(workspaces[0]!.name)
  await expect(soul).toContainText("青竹")
  const choose = async (id: string) => {
    await soul.click()
    await page.locator(`[data-soul-id="${id}"]`).click()
  }
  const go = async (index: number) => {
    const item = workspaces[index]!
    await project.click()
    await page.locator(`[data-home-project-id="${item.id}"]`).click()
    await expect(project).toContainText(item.name)
  }
  await choose("lake")
  await go(1)
  await expect(soul).toContainText("青竹")
  await choose("bamboo")
  await go(0)
  await expect(soul).toContainText("镜湖")
  await go(1)
  await expect(soul).toContainText("青竹")
  expect(calls).toEqual({ souls: 1, companions: 0 })

  // A sent or discarded draft leaves only the workspace preference behind.
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("RedCode.gui-v2.new-draft.v1:") && key.endsWith(":soul")) localStorage.removeItem(key)
    }
  })
  await page.reload()
  await expect(project).toBeVisible()
  if (!(await project.innerText()).includes(workspaces[0]!.name)) await go(0)
  await expect(soul).toContainText("镜湖")
  await go(1)
  await expect(soul).toContainText("青竹")
  if (process.env.REDCODE_E2E_CAPTURE_SOUL_ROSTER === "1") {
    await page.screenshot({ path: info.outputPath("RedSpace-切换工作区-Soul.png"), animations: "disabled" })
  }
})
