import { expect, test, type Page, type Route } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test.use({ trace: "off" })

// 服务端目录夹具：不依赖本机文件系统，只验证 V2 的 path.get / file.list 请求与选择结果。
const home = "/srv/home"
const selected = "/srv/home/project"
const serverPort = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"

type Node = { name: string; path: string; absolute: string; type: "file" | "directory"; ignored: boolean }

function directory(directory: string, name: string): Node {
  return { name, path: name, absolute: `${directory.replace(/\/$/, "")}/${name}`, type: "directory", ignored: false }
}

function entries(directoryPath: string): Node[] {
  if (directoryPath === "/srv") return [directory("/srv", "home")]
  if (directoryPath === home)
    return [
      directory(home, "project"),
      { name: "notes.txt", path: "notes.txt", absolute: `${home}/notes.txt`, type: "file", ignored: false },
    ]
  if (directoryPath === selected) return [directory(selected, "src")]
  return []
}

function pathInfo(url: URL) {
  const directory = url.searchParams.get("directory") ?? home
  return { home, state: "/srv/state", config: "/srv/config", worktree: directory, directory }
}

async function mockServerDirectories(page: Page) {
  const onServer = (path: string) => (url: URL) => url.port === serverPort && url.pathname === path
  await page.route(onServer("/path"), (route: Route) =>
    route.fulfill({ json: pathInfo(new URL(route.request().url())) }),
  )
  await page.route(onServer("/file"), (route: Route) => {
    const url = new URL(route.request().url())
    return route.fulfill({ json: entries(url.searchParams.get("directory") ?? "") })
  })
}

async function openPicker(page: Page) {
  await page.goto("/")
  await expect(page.locator('[data-component="gui-v2"]')).toBeVisible()
  await expect(page.locator("[data-home-project]")).toBeVisible()
  await page.locator("[data-home-project]").click()
  await page.locator('[data-action="new-folder-session"]').click()
  const picker = page.locator('[data-component="server-directory-picker"]')
  await expect(picker).toBeVisible()
  return picker
}

test.beforeEach(async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await mockServerDirectories(page)
})

test("the Web workbench opens the server picker and selects a server folder", async ({ page }) => {
  // On a remote HTTP origin getRandomValues is available, but SubtleCrypto is not.
  await page.addInitScript(() => Object.defineProperty(window.crypto, "subtle", { value: undefined }))
  const picker = await openPicker(page)
  await expect(picker.locator(`[data-directory="${home}/project"]`)).toBeVisible()
  // 只有目录能进入：同一层的文件不进列表。
  await expect(picker.locator(`[data-directory="${home}/notes.txt"]`)).toHaveCount(0)

  await picker.locator(`[data-directory="${home}/project"]`).click()
  await expect(picker.locator('[data-slot="directory-current"]')).toHaveText(selected)
  await expect(picker.locator('[data-directory="/srv/home/project/src"]')).toBeVisible()

  await picker.locator('[data-action="select-directory"]').click()
  await expect(page).toHaveURL(new RegExp(`#code/${fixture.project.id}/new(%3A|:)`))
  const tree = page.locator("[data-home-tree]")
  const current = page.locator('[data-home-worktree][aria-pressed="true"] small')
  await tree.click()
  await expect(current).toHaveText(selected)
  const draft = page.url()
  await page.reload()
  await tree.click()
  await expect(current).toHaveText(selected)
  const reopened = await openPicker(page)
  await reopened.locator(`[data-directory="${selected}"]`).click()
  await reopened.locator('[data-action="select-directory"]').click()
  await expect(page).toHaveURL(draft)
  await tree.click()
  await expect(current).toHaveText(selected)
})

test("typed server paths must exist, and cancel or Escape leaves the workspace alone", async ({ page }) => {
  const picker = await openPicker(page)
  await picker.locator('[data-action="directory-path"]').fill("/srv/missing")
  await picker.locator('[data-action="directory-view"]').click()
  await expect(picker.locator('[data-action="directory-retry"]')).toBeVisible()
  await expect(picker.locator('[data-action="select-directory"]')).toBeDisabled()
  expect(new URL(page.url()).hash).not.toContain(`#code/${fixture.project.id}/new`)

  await picker.locator('[data-action="cancel-directory"]').click()
  await expect(page.locator('[data-component="server-directory-picker"]')).toHaveCount(0)
  expect(new URL(page.url()).hash).not.toContain(`#code/${fixture.project.id}/new`)

  const reopened = await openPicker(page)
  await page.keyboard.press("Escape")
  await expect(reopened).toHaveCount(0)
  await expect(page.locator(".workbench-project-picker")).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page.locator(".workbench-project-picker")).toHaveCount(0)
})
