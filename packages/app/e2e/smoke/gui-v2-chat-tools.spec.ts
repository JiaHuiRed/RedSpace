import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

const api = (path: string) => (url: URL) =>
  url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") && url.pathname === path

test("a Chat companion session offers the dream diary but not the desktop-only relay", async ({ page }) => {
  const companion = { id: "companion_v2", name: "Maple", soulID: "maple", directory: fixture.directory }
  const chat = {
    ...fixture.sessions[1]!,
    mode: "chat",
    companionID: companion.id,
    directory: companion.directory,
    parentID: undefined,
  }
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(api("/companion"), (route) => route.fulfill({ json: [companion] }))
  await page.route(api("/experimental/session"), (route) => route.fulfill({ json: [chat] }))
  await page.route(api(`/session/${chat.id}`), (route) => route.fulfill({ json: chat }))
  await page.route(api(`/companion/${companion.id}`), (route) =>
    route.fulfill({
      json: {
        profile: {
          id: companion.id,
          name: companion.name,
          soulID: companion.soulID,
          directory: companion.directory,
          createdAt: 1,
          files: 1,
          warnings: [],
          timezone: "UTC",
          needsSetup: false,
          introduction: "complete",
        },
        user: "",
        companionName: companion.name,
        userName: "",
        paths: { directory: companion.directory, user: "", identity: "", memory: "", soul: "" },
      },
    }),
  )
  await page.route(api(`/companion/${companion.id}/dreams`), (route) =>
    route.fulfill({ json: { content: "", dreams: [], lastDreamAt: undefined } }),
  )

  await page.goto(`/v2.html#chat/${companion.id}/${chat.id}`)
  const tools = page.locator('[data-action="chat-companion-tools"]')
  await expect(tools).toBeVisible()
  await tools.click()
  // 网页端没有桌面桥：微信接力不出现，梦境日记照常可用。
  await expect(page.locator('[data-action="dream-diary-open"]')).toBeVisible()
  await expect(page.locator('[data-action="weixin-relay-open"]')).toHaveCount(0)

  await page.locator('[data-action="dream-diary-open"]').click()
  await expect(page.locator('[data-slot="dream-diary"]')).toBeVisible()
  await expect(page.locator('[data-slot="dream-diary-settings"]')).toBeVisible()
  await page.locator('[data-action="dream-diary-close"]').click()
  await expect(page.locator('[data-slot="dream-diary"]')).toHaveCount(0)
})
