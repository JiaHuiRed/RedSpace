// V2 旧消息回滚与兄弟版本：先用已加载的用户轮次验证，再切换版本并重读当前分支。
// revert / unrevert / select 都按真实方法、路径和请求体断言；失败以 HTTP 状态表达。
import { expect, test, type Page, type Route } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

test.use({ trace: "off" })

const PORT = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
const id = fixture.sourceID
const directory = fixture.directory
const session = fixture.sessions.find((item) => item.id === id)!

type Part = { type: string; text?: string }
type Row = { info: { id: string; role: "user" | "assistant"; time: { created: number } }; parts: Part[] }

// 只加载三轮：回滚、恢复和版本切换都不需要长历史，但要保证目标行已挂载。
const loaded = ((fixture.messages[id] ?? []).slice(0, 6) as unknown as Row[]).slice()
const users = loaded.filter((row) => row.info.role === "user")
const textOf = (row: Row) => row.parts.find((part) => part.type === "text")?.text ?? ""

type Command = { method: string; path: string; body?: unknown; url?: string }

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    headers: { "access-control-allow-origin": "*" },
    body: JSON.stringify(body ?? null),
  })
}

async function open(
  page: Page,
  options: {
    commands: Command[]
    versions?: () => unknown[]
    lists: URL[]
    revertStatus?: number
    revertGate?: Promise<void>
  },
) {
  await mockRedCodeServer(page, {
    provider: fixture.provider,
    directory,
    project: fixture.project,
    sessions: fixture.sessions,
    pageMessages: () => ({ items: loaded }),
  })
  // 会话详情带回一样的会话字段，避免标题和路由状态落空。
  await page.route(
    (url) => url.port === PORT && url.pathname === `/session/${id}`,
    (route) => json(route, session),
  )
  const command = (path: string, name: string, reply: (body: unknown) => unknown) =>
    page.route(
      (url) => url.port === PORT && url.pathname === `/session/${id}/${path}`,
      async (route) => {
        const body = route.request().postDataJSON()
        options.commands.push({ method: "POST", path: name, body })
        if (name === "revert") await options.revertGate
        if (options.revertStatus && name === "revert")
          return json(route, { error: { message: "busy" } }, options.revertStatus)
        return json(route, reply(body))
      },
    )
  await command("revert", "revert", (body) => ({
    ...session,
    revert: { messageID: (body as { messageID: string }).messageID },
  }))
  await command("unrevert", "unrevert", () => session)
  await page.route(
    (url) => url.port === PORT && /^\/session\/[^/]+\/message\/[^/]+\/select$/.test(url.pathname),
    async (route) => {
      const body = route.request().postDataJSON()
      options.commands.push({ method: "POST", path: "select", body, url: new URL(route.request().url()).pathname })
      return json(route, session)
    },
  )
  await page.route(
    (url) => url.port === PORT && url.pathname === `/session/${id}/message-versions`,
    (route) => json(route, options.versions?.() ?? []),
  )
  page.on("request", (request) => {
    const url = new URL(request.url())
    if (url.port !== PORT) return
    if (url.pathname === `/session/${id}/message`) options.lists.push(url)
  })
  await page.goto(`/v2.html#code/${fixture.project.id}/${id}`)
  const reader = page.locator('main [data-component="session-reader"]')
  await expect(reader.locator('[data-slot="row"]').first()).toBeVisible()
  return reader
}

test("rewinding a user turn puts its text in the editor and the dock restores the suffix", async ({ page }, info) => {
  const commands: Command[] = []
  const lists: URL[] = []
  await page.setViewportSize({ width: 1440, height: 900 })
  const reader = await open(page, { commands, lists })
  const draft = reader.locator('textarea[data-slot="draft"]')
  await expect(draft).toHaveValue("")
  expect(users.length).toBeGreaterThanOrEqual(3)

  const first = page.locator(`[data-slot="viewport"] [data-row-id="${users[0]!.info.id}"]`)
  // 第一次只打开确认，取消不触发真实 revert。
  await first.hover()
  await first.locator('[data-action="revert-message"]').click()
  const confirm = page.getByRole("alertdialog")
  await expect(confirm).toBeVisible()
  await expect(confirm.locator('[data-action="cancel-rewind"]')).toBeFocused()
  expect(commands).toEqual([])
  await page.keyboard.press("Escape")
  await expect(confirm).toHaveCount(0)
  await expect(first.locator('[data-action="revert-message"]')).toBeFocused()
  expect(commands).toEqual([])
  await first.locator('[data-action="revert-message"]').click()
  await confirm.locator('[data-action="confirm-rewind"]').click()
  await expect.poll(() => commands.length).toBe(1)
  expect(commands[0]).toEqual({ method: "POST", path: "revert", body: { messageID: users[0]!.info.id } })
  await expect(draft).toHaveValue(textOf(users[0]!))
  await page.screenshot({ path: info.outputPath("rewind-light.png") })

  // 恢复栏列出回滚点起的用户轮次；展开后逐条恢复，边界一步步前移。
  const dock = page.locator('[data-slot="revert-dock"]')
  await expect(dock).toBeVisible()
  await expect(dock.locator('[data-action="toggle-revert-dock"]')).toHaveAttribute("aria-expanded", "false")
  await dock.locator('[data-action="toggle-revert-dock"]').click()
  await expect(dock.locator('[data-action="restore-message"]')).toHaveCount(users.length)

  await dock.locator(`[data-message-id="${users[0]!.info.id}"] [data-action="restore-message"]`).click()
  await expect.poll(() => commands.length).toBe(2)
  expect(commands[1]).toEqual({ method: "POST", path: "revert", body: { messageID: users[1]!.info.id } })
  await expect(draft).toHaveValue(textOf(users[1]!))

  // 边界变化会收起列表：重新展开，继续前移到下一条用户轮次。
  await dock.locator('[data-action="toggle-revert-dock"]').click()
  await dock.locator(`[data-message-id="${users[1]!.info.id}"] [data-action="restore-message"]`).click()
  await expect.poll(() => commands.length).toBe(3)
  expect(commands[2]).toEqual({ method: "POST", path: "revert", body: { messageID: users[2]!.info.id } })
  await expect(draft).toHaveValue(textOf(users[2]!))

  // 只剩最后一条：恢复它就是全部恢复，草稿随之清空。
  await dock.locator('[data-action="toggle-revert-dock"]').click()
  await dock.locator(`[data-message-id="${users[2]!.info.id}"] [data-action="restore-message"]`).click()
  await expect.poll(() => commands.length).toBe(4)
  expect(commands[3]).toEqual({ method: "POST", path: "unrevert", body: null })
  await expect(dock).toHaveCount(0)
  await expect(draft).toHaveValue("")
})

test("a rewind response does not overwrite a newer draft", async ({ page }) => {
  const commands: Command[] = []
  const gate = Promise.withResolvers<void>()
  const reader = await open(page, { commands, lists: [], revertGate: gate.promise })
  const draft = reader.locator('textarea[data-slot="draft"]')
  const row = page.locator(`[data-slot="viewport"] [data-row-id="${users[0]!.info.id}"]`)
  await row.hover()
  await row.locator('[data-action="revert-message"]').click()
  await page.locator('[data-action="confirm-rewind"]').click()
  await expect.poll(() => commands.length).toBe(1)
  await draft.fill("typed while the rewind was in flight")
  gate.resolve()
  await expect(reader.locator('[data-slot="revert-dock"]')).toBeVisible()
  await expect(draft).toHaveValue("typed while the rewind was in flight")
})

test("a busy server keeps the draft and the transcript on a failed rewind", async ({ page }) => {
  const commands: Command[] = []
  const lists: URL[] = []
  const reader = await open(page, { commands, lists, revertStatus: 409 })
  const draft = reader.locator('textarea[data-slot="draft"]')
  await draft.fill("next draft")
  const first = page.locator(`[data-slot="viewport"] [data-row-id="${users[0]!.info.id}"]`)
  await first.hover()
  await first.locator('[data-action="revert-message"]').click()
  await page.locator('[data-action="confirm-rewind"]').click()
  await expect(page.locator('[data-slot="rewind-error"]')).toContainText("Stop the current reply")
  await expect(draft).toHaveValue("next draft")
  await expect(page.locator('[data-slot="revert-dock"]')).toHaveCount(0)
})

test("switching a sibling version re-reads the branch and stays usable in a narrow window", async ({ page }, info) => {
  const commands: Command[] = []
  const lists: URL[] = []
  const groups = [
    {
      versions: [
        { messageID: users[0]!.info.id, timeCreated: users[0]!.info.time.created },
        { messageID: "msg_smoke_alt", timeCreated: users[0]!.info.time.created + 1 },
      ],
      current: users[0]!.info.id,
    },
  ]
  // 窄窗与暗色在首次导航前生效，截图反映真实的首屏排版。
  await page.setViewportSize({ width: 390, height: 760 })
  await page.emulateMedia({ colorScheme: "dark" })
  const reader = await open(page, { commands, lists, versions: () => groups })
  const versions = page.locator('[data-slot="versions"]')
  await expect(versions).toBeVisible()
  await expect(versions).toContainText("1/2")
  await expect(versions.locator('[data-action="version-prev"]')).toBeDisabled()
  // 截图要看到切换器本身，而不是只证明它在 DOM 里。
  await versions.scrollIntoViewIfNeeded()
  await expect(versions).toBeInViewport()
  await page.screenshot({ path: info.outputPath("rewind-narrow-dark.png") })

  const before = lists.length
  await versions.locator('[data-action="version-next"]').click()
  await expect.poll(() => commands.length).toBe(1)
  // messageID 走路由段，不在请求体里。
  expect(commands[0]!.url).toBe(`/session/${id}/message/msg_smoke_alt/select`)
  expect(commands[0]!.body).toBeNull()
  // 换分支后旧窗口不可信：阅读器整窗重读，而不是在本地拼接。
  await expect.poll(() => lists.length).toBeGreaterThan(before)
  await expect(reader.locator('[data-slot="row"]').first()).toBeVisible()
})
