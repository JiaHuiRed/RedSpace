import { expect, test } from "@playwright/test"
import { captureVisual } from "../utils/capture-visual"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

const api = (path: string) => (url: URL) =>
  url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") && url.pathname === path

function json(body: unknown, status = 200) {
  return {
    status,
    contentType: "application/json",
    headers: { "access-control-allow-origin": "*" },
    body: JSON.stringify(body ?? null),
  }
}

const patch = (file: string, line: string) => [
  `diff --git a/${file} b/${file}`,
  "@@ -1 +1,2 @@",
  "-old line",
  `+${line}`,
  `+${line} again`,
  "",
].join("\n")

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
  await captureVisual(page, info, "file-tree.png")

  // 展开目录会按路径取下一层。
  await page.locator('[data-action="project-panel-dir"][data-path="src"]').click()
  await expect(page.locator('[data-action="project-panel-file"][data-path="src/app.ts"]')).toBeVisible()

  const draft = page.locator('main textarea[data-slot="draft"]')
  await draft.fill("See the code")
  await draft.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(3, 3))
  const row = page.locator('.gui-v2-project-file-row:has([data-path="src/app.ts"])')
  await row.hover()
  await row.locator('[data-action="reference-file"]').click()
  await expect(draft).toHaveValue("See @src/app.ts the code")
  await expect(page.locator('[data-slot="attachment"]')).toContainText("app.ts")
  await page.locator('[data-slot="file-head"] [data-action="reference-file"]').click()
  await expect(draft).toHaveValue("See @src/app.ts @README.md the code")
  await expect(page.locator('[data-slot="attachment"]')).toHaveCount(2)

  // 再点侧栏按钮整栏收起。
  await rail.click()
  await expect(page.locator('[data-component="project-panel"]')).toHaveCount(0)
  await expect(rail).toHaveAttribute("aria-pressed", "false")
})

test("the changes tab offers a default-branch comparison only off the default branch and diffs in that directory", async ({
  page,
}) => {
  const requests: URL[] = []
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  // The default stub ends the stream immediately. Keep it open so this request count
  // measures the scope switch alone. project-panel.test.tsx covers a disconnect mid-switch.
  await page.addInitScript(() => {
    const original = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href)
      if (url.pathname !== "/global/event") return original(input, init)
      return Promise.resolve(new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } }))
    }
  })
  // 外壳当前目录一路带到 git 信息与两种 diff；mock 兜底给的是 main/main。
  await page.route(api("/vcs"), (route) => {
    requests.push(new URL(route.request().url()))
    return route.fulfill(json({ branch: "feature/x", default_branch: "main" }))
  })
  let branchText = "branch line"
  const staleWorktree = Promise.withResolvers<void>()
  const staleWorktreeSettled = Promise.withResolvers<void>()
  await page.route(api("/vcs/diff"), async (route) => {
    const url = new URL(route.request().url())
    requests.push(url)
    const branch = url.searchParams.get("mode") === "branch"
    const file = branch ? "branch.ts" : "worktree.ts"
    const selected = url.searchParams.get("file")
    const stale = !branch && selected === file
    if (stale) await staleWorktree.promise
    await route.fulfill(
      json([
        {
          file,
          ...(selected === file ? { patch: patch(file, branch ? branchText : "old worktree response") } : {}),
          additions: 2,
          deletions: 1,
          status: "modified",
        },
      ]),
    ).finally(() => {
      if (stale) staleWorktreeSettled.resolve()
    })
  })

  const session = fixture.sessions[0]!
  await page.goto(`/v2.html#code/${fixture.project.id}/${session.id}`)
  const capsule = page.locator('[data-component="reader-capsules"]')
  await expect(capsule).toBeVisible()
  if (!(await capsule.locator('[data-slot="capsules-panel"]').isVisible())) await capsule.locator('[data-action="open-capsules"]').click()
  await capsule.locator('[data-tab="review"]').click()

  const panel = page.locator('[data-component="project-panel"]')
  const scope = panel.locator('[data-slot="change-scope"]')
  await expect(panel.locator('[data-action="project-panel-change"][data-path="worktree.ts"]')).toHaveAttribute("aria-current", "true")
  await expect.poll(() => requests.some((url) => url.searchParams.get("file") === "worktree.ts")).toBe(true)
  await expect(scope.locator('input[value="branch"]')).toHaveCount(1)
  await expect(panel.locator('[data-action="project-panel-change"][data-path="branch.ts"]')).toHaveCount(0)

  await expect(scope.locator('input[value="worktree"]')).toBeChecked()
  await scope.locator('input[value="worktree"]').focus()
  await page.keyboard.press("ArrowRight")
  await expect(scope.locator('input[value="branch"]')).toBeChecked()
  // 换来源后列表来自 mode=branch，旧行不留在原地。
  await expect(panel.locator('[data-action="project-panel-change"][data-path="branch.ts"]')).toBeVisible()
  await expect(panel.locator('[data-action="project-panel-change"][data-path="worktree.ts"]')).toHaveCount(0)
  await panel.locator('[data-action="project-panel-change"][data-path="branch.ts"]').click()
  await expect(panel.locator('[data-slot="diff"]')).toContainText("branch line")

  // 主动进入审查时，唯一的小改动只请求一次。切换比较范围仍等用户点选。
  expect(requests.find((url) => url.pathname === "/vcs")!.searchParams.get("directory")).toBe(fixture.directory)
  const diffs = requests.filter((url) => url.pathname === "/vcs/diff")
  expect(diffs.map((url) => [
    url.searchParams.get("mode"),
    url.searchParams.get("patch"),
    url.searchParams.get("file"),
  ])).toEqual([
    ["git", "false", null],
    ["git", null, "worktree.ts"],
    ["branch", "false", null],
    ["branch", null, "branch.ts"],
  ])
  expect(diffs.every((url) => url.searchParams.get("directory") === fixture.directory)).toBe(true)
  expect(requests.some((url) => url.pathname.startsWith("/session/"))).toBe(false)

  branchText = "refreshed branch"
  await panel.locator('[data-action="project-panel-refresh-changes"]').click()
  await expect(panel.locator('[data-slot="diff"]')).toContainText("refreshed branch")

  // 回到工作树来源，列表跟着换回去；切换来源时旧文件请求不得覆盖新 patch。
  await scope.locator('[data-change-scope="worktree"]').click()
  await expect(panel.locator('[data-action="project-panel-change"][data-path="worktree.ts"]')).toBeVisible()
  await expect(panel.locator('[data-action="project-panel-change"][data-path="branch.ts"]')).toHaveCount(0)
  const requested = page.waitForRequest((r) => new URL(r.url()).searchParams.get("file") === "worktree.ts")
  await panel.locator('[data-action="project-panel-change"][data-path="worktree.ts"]').click()
  await requested
  await scope.locator('[data-change-scope="branch"]').click()
  await panel.locator('[data-action="project-panel-change"][data-path="branch.ts"]').click()
  await expect(panel.locator('[data-slot="diff"]')).toContainText("refreshed branch")
  staleWorktree.resolve()
  await staleWorktreeSettled.promise
  await expect(panel.locator('[data-slot="diff"]')).toContainText("refreshed branch")
})

test("a default branch or a missing git answer keeps the comparison out of the changes tab", async ({ page }) => {
  const modes: (string | null)[] = []
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(api("/vcs"), (route) =>
    route.fulfill(json({ branch: "main", default_branch: "main" })),
  )
  await page.route(api("/vcs/diff"), (route) => {
    modes.push(new URL(route.request().url()).searchParams.get("mode"))
    return route.fulfill(json([]))
  })

  const session = fixture.sessions[0]!
  await page.goto(`/v2.html#code/${fixture.project.id}/${session.id}`)
  const capsule = page.locator('[data-component="reader-capsules"]')
  await expect(capsule).toBeVisible()
  if (!(await capsule.locator('[data-slot="capsules-panel"]').isVisible())) await capsule.locator('[data-action="open-capsules"]').click()
  await capsule.locator('[data-tab="review"]').click()

  const panel = page.locator('[data-component="project-panel"]')
  const scope = panel.locator('[data-slot="change-scope"]')
  await expect(panel.locator('[data-slot="changes-empty"]')).toBeVisible()
  await expect(scope.locator('input[value="worktree"]')).toBeChecked()
  await expect(scope.locator('input[value="branch"]')).toHaveCount(0)
  expect(modes).toEqual(["git"])
})
