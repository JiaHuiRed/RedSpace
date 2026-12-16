import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { summary } from "./flight-recorder.fixture"
import { fixture, pageMessages } from "./session-timeline.fixture"

test("the flight recorder opens in the side pane from the rail and closes again", async ({ page }, info) => {
  const queries: string[] = []
  await mockRedCodeServer(page, {
    ...fixture,
    pageMessages,
    flightRecorderSummary: (query) => {
      queries.push(`summary:${query.toString()}`)
      return summary
    },
    flightRecorderRows: (query) => {
      queries.push(`rows:${query.toString()}`)
      return { items: [], next: undefined }
    },
  })
  await page.goto("/v2.html")
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(String(error)))
  // 等首页目标加载完再点，与真实使用一致；此刻 scope 已经稳定。
  await expect(page.locator("[data-home-project]")).toBeVisible()
  await expect(page.locator("[data-home-project]")).toContainText(fixture.project.name)
  const flight = page.locator('[data-action="rail-flight"]')
  if (!(await flight.isVisible())) await page.locator('[aria-controls="gui-v2-rail-details"]').click()
  await flight.click()
  const pane = page.locator('[data-slot="flight-recorder-scroll"]')
  await expect(pane).toBeVisible()
  // 面板按当前目录取数，不是服务端默认实例。
  await expect.poll(() => queries.length).toBeGreaterThan(0)
  await expect
    .poll(() => queries.every((query) => query.includes(encodeURIComponent(fixture.directory).slice(0, 8)) || query.includes("directory=")))
    .toBe(true)
  const side = page.locator(".gui-v2-side")
  await expect(side.getByRole("heading")).toHaveCount(1)
  await expect(side.locator('[data-testid="flight-recorder-global-steps-hit-rate"]')).toBeVisible()
  await expect(side.getByTestId("flight-recorder-global-mcp-title")).toBeVisible()
  await expect(side.getByTestId("flight-recorder-global-mcp-webqa")).toContainText("4")
  await expect(side.getByTestId("flight-recorder-global-mcp-fff")).toContainText("3")
  await expect(side.locator(".recorder-metrics").first().locator("summary")).toBeVisible()
  await side.locator(".recorder-filters > summary").click()
  await expect(side.getByTestId("flight-recorder-global-model-input")).toBeVisible()
  await side.locator(".recorder-filters > summary").click()
  expect(errors).toEqual([])
  await page.screenshot({ path: info.outputPath("flight-pane.png") })

  await page.locator('[data-action="close-side-pane"]').click()
  await expect(page.locator('[data-slot="flight-recorder-scroll"]')).toHaveCount(0)
})
