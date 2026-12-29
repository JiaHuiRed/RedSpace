import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

const api = (path: string) => (url: URL) =>
  url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") && url.pathname === path

const serverPort = (url: URL) => url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096")

const time = { created: 1700000010000, updated: 1700000010000 }

test("the home draft creates a new worktree on its first send and starts the session inside it", async ({
  page,
}) => {
  const worktree = `${fixture.directory}-feature`
  const created = {
    id: "ses_v2_worktree",
    slug: "worktree",
    projectID: fixture.project.id,
    directory: worktree,
    mode: "code",
    title: "In a new worktree",
    version: "dev",
    time,
  }
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  let serverSessions = [...fixture.sessions]
  const worktreeCalls: string[] = []
  const creates: { body: unknown; directory: string | null }[] = []
  const prompts: { body: { parts?: Array<{ type?: string; text?: string }> }; directory: string | null }[] = []
  await page.route(api("/experimental/worktree"), (route) => {
    const request = route.request()
    expect(request.method()).toBe("POST")
    worktreeCalls.push(new URL(request.url()).searchParams.get("directory")!)
    return route.fulfill({ json: { directory: worktree } })
  })
  await page.route(api("/session"), (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (request.method() === "GET") return route.fulfill({ json: serverSessions })
    creates.push({ body: request.postDataJSON(), directory: url.searchParams.get("directory") })
    serverSessions = [created, ...serverSessions]
    return route.fulfill({ json: created })
  })
  await page.route(api(`/session/${created.id}`), (route) => route.fulfill({ json: created }))
  await page.route(api(`/session/${created.id}/prompt_async`), (route) => {
    const url = new URL(route.request().url())
    prompts.push({ body: route.request().postDataJSON(), directory: url.searchParams.get("directory") })
    return route.fulfill({ status: 204 })
  })
  await page.route(
    (url: URL) => serverPort(url) && new RegExp(`^/session/${created.id}/message/[^/]+$`).test(url.pathname),
    (route) => {
      const messageID = new URL(route.request().url()).pathname.split("/").pop()!
      const parts = prompts[0]?.body.parts ?? []
      return route.fulfill({
        json: {
          info: { id: messageID, role: "user", sessionID: created.id },
          parts: parts.map((part) => ({ ...part, sessionID: created.id, messageID })),
        },
      })
    },
  )

  await page.goto("/v2.html")
  await page.locator("[data-home-project]").click()
  await page.locator(`[data-home-project-id="${fixture.project.id}"]`).click()
  const tree = page.locator("[data-home-tree]")
  await expect(tree).toBeVisible()
  // 选「新建工作树」只是记下意图：不建目录、不建会话，刷新后仍在。
  await tree.click()
  await page.locator('[data-home-worktree="create"]').click()
  await expect(tree).toContainText("New worktree")
  // 再点当前项目只是关闭选择器，不应重置已选的工作树。
  await page.locator("[data-home-project]").click()
  await page.locator(`[data-home-project-id="${fixture.project.id}"]`).click()
  await expect(tree).toContainText("New worktree")
  await page.reload()
  await expect(tree).toContainText("New worktree")
  expect(worktreeCalls).toEqual([])
  expect(creates).toEqual([])

  // 换回已有工作树会撤掉意图，再选一次才带着走。
  await tree.click()
  await page.locator("[data-home-worktree]", { hasText: "Main worktree" }).click()
  await expect(tree).not.toContainText("New worktree")
  await tree.click()
  await page.locator('[data-home-worktree="create"]').click()
  await expect(tree).toContainText("New worktree")

  const draft = page.locator('textarea[data-slot="draft"]')
  const text = "start in a fresh worktree"
  await draft.fill(text)
  await page.locator('[data-action="send-message"]').click()
  await expect.poll(() => prompts.length).toBe(1)
  // 工作树只按项目根建一次；会话和首条消息都落在新目录里。
  expect(worktreeCalls).toEqual([fixture.directory])
  expect(creates).toHaveLength(1)
  expect(creates[0]?.directory).toBe(worktree)
  expect(creates[0]?.body).toMatchObject({ mode: "code" })
  expect(prompts[0]?.directory).toBe(worktree)
  expect(prompts[0]?.body.parts?.filter((part) => part.type === "text").map((part) => part.text)).toEqual([text])
  await expect(page).toHaveURL(new RegExp(`#code/${fixture.project.id}/${created.id}$`))
  await expect(page.locator('[data-slot="session-directory"]')).toHaveText(worktree)
})

test("the new-worktree choice stays out of reach for a folder that is not a Git checkout", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(api("/vcs"), (route) => route.fulfill({ json: { branch: "" } }))
  await page.goto("/v2.html#code")
  const tree = page.locator("[data-home-tree]")
  await expect(tree).toBeVisible()
  await tree.click()
  // 非 Git 目录拿不到分支名，菜单里只有已有目录，不出现新建入口。
  await expect(page.locator("[data-home-worktree]", { hasText: "Main worktree" })).toBeVisible()
  await expect(page.locator('[data-home-worktree="create"]')).toHaveCount(0)
})
