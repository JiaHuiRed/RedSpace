import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

test("a cold deep link seeds a draft without sending and a warm link preserves it", async ({ page }) => {
  const link = (prompt: string) =>
    `redcode://new-session?${new URLSearchParams({ directory: fixture.directory, prompt })}`
  await page.addInitScript((first) => {
    Object.assign(window, { firstDeepLink: first })
  }, link("Open me as a draft"))
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: [] }) })
  await page.route("**/verify-v2-host.html", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<div id="root"></div><script type="module" src="/e2e/smoke/gui-v2-host.fixture.tsx"></script>',
    }),
  )
  const writes: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && /^\/session(?:\/|$)/.test(new URL(request.url()).pathname))
      writes.push(request.url())
  })
  await page.goto("/verify-v2-host.html#chat")
  await expect(page).toHaveURL(new RegExp(`#code/${fixture.project.id}/new$`))
  const draft = page.locator('textarea[data-slot="draft"]')
  await expect(draft).toHaveValue("Open me as a draft")
  await draft.fill("")
  await page.evaluate((url) => window.dispatchEvent(new CustomEvent("fixture:deep-link", { detail: [url] })), link("Warm link on the same route"))
  await expect(draft).toHaveValue("Warm link on the same route")
  await draft.fill("Keep my own text")
  await page.evaluate((hash) => { location.hash = hash }, `#code/${fixture.project.id}/${fixture.sourceID}`)
  await expect(page.locator("main h1")).toHaveText(fixture.expected.sourceTitle)
  await expect(draft).toHaveValue("")
  await page.evaluate((url) => window.dispatchEvent(new CustomEvent("fixture:deep-link", { detail: [url] })), link("Do not overwrite"))
  await expect(page).toHaveURL(new RegExp(`#code/${fixture.project.id}/new$`))
  await expect(draft).toHaveValue("Keep my own text")
  expect(writes).toHaveLength(0)
})
