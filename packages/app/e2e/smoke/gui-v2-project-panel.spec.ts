import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

const api = (path: string) => (url: URL) =>
  url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") && url.pathname === path

test("the file tree opens from the rail button, shows a file, and closes again", async ({ page }, info) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(api("/file"), (route) => {
    const path = new URL(route.request().url()).searchParams.get("path") ?? ""
    return route.fulfill({
      json:
        path === ""
          ? [
              { name: "README.md", path: "README.md", type: "file", ignored: false },
              { name: "src", path: "src", type: "directory", ignored: false },
            ]
          : [{ name: "app.ts", path: `${path}/app.ts`, type: "file", ignored: false }],
    })
  })
  await page.route(api("/file/content"), (route) =>
    route.fulfill({
      json: { type: "text", content: "export const app = 1\n", path: "README.md" },
    }),
  )

  const session = fixture.sessions[0]!
  await page.goto(`/v2.html#code/${fixture.project.id}/${session.id}`)
  await expect(page.locator('[data-component="session-reader"]')).toBeVisible()

  // 不常驻：进入会话时左栏不存在。
  await expect(page.locator('[data-component="project-panel"]')).toHaveCount(0)

  const rail = page.locator('[data-action="rail-project"]')
  await expect(rail).toBeVisible()
  await expect(rail).toHaveAttribute("aria-pressed", "false")
  await rail.click()
  await expect(page.locator('[data-component="project-panel"]')).toBeVisible()
  await expect(rail).toHaveAttribute("aria-pressed", "true")
  await expect(page.locator('[data-action="project-panel-file"][data-path="README.md"]')).toBeVisible()
  // 侧栏只有一栏宽：文件树在上、内容在下，点文件就地显示。
  await page.locator('[data-action="project-panel-file"][data-path="README.md"]').click()
  await expect(page.locator('[data-slot="file-view"]')).toContainText("export const app = 1")
  await page.screenshot({ path: info.outputPath("file-tree.png") })

  // 展开目录会按路径取下一层。
  await page.locator('[data-action="project-panel-dir"][data-path="src"]').click()
  await expect(page.locator('[data-action="project-panel-file"][data-path="src/app.ts"]')).toBeVisible()

  // 再点侧栏按钮整栏收起。
  await rail.click()
  await expect(page.locator('[data-component="project-panel"]')).toHaveCount(0)
  await expect(rail).toHaveAttribute("aria-pressed", "false")
})
