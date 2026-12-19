import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test("Code startup overlaps the Soul roster and reader load with project discovery", async ({ page }) => {
  const api = (path: string) => (url: URL) =>
    url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") && url.pathname === path
  const catalog = Promise.withResolvers<void>()
  const roster = Promise.withResolvers<void>()
  const projectsRequested = Promise.withResolvers<void>()
  const models = Promise.withResolvers<void>()
  const requests: string[] = []
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(api("/project"), async (route) => {
    projectsRequested.resolve()
    await catalog.promise
    await route.fulfill({ json: [fixture.project] })
  })
  await page.route(api("/soul"), async (route) => {
    requests.push("soul")
    await roster.promise
    await route.fulfill({ json: [{ id: "yuqi", name: "Yuqi", displayName: "Yuqi", commitPrefix: "" }] })
  })
  await page.route(api("/config/providers"), async (route) => {
    requests.push("models")
    await models.promise
    await route.fulfill({
      json: {
        providers: [{ id: "local", name: "Local", models: { test: { id: "test", name: "test" } } }],
        default: { local: "test" },
      },
    })
  })
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/src/gui-v2/session-reader.tsx") requests.push("reader")
  })
  try {
    await page.goto("/v2.html", { waitUntil: "domcontentloaded" })
    await projectsRequested.promise
    // Hold /project until both independent requests have started.
    await expect.poll(() => requests.includes("soul") && requests.includes("reader"), { timeout: 3500 }).toBe(true)
    expect(requests).not.toContain("models")
    roster.resolve()
    catalog.resolve()

    const editor = page.locator('textarea[data-slot="draft"]')
    await expect(editor).toBeVisible()
    await editor.fill("Typing does not wait for model options")
    await expect(page.locator(".gui-v2-soul-trigger")).toContainText("Yuqi")
    await expect.poll(() => requests.filter((item) => item === "soul").length).toBe(1)
    models.resolve()
    await expect(page.locator('[data-action="choose-model"]')).toContainText("test")
  } finally {
    catalog.resolve()
    roster.resolve()
    models.resolve()
  }
})
