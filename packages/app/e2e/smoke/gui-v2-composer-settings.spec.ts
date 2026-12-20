import { expect, test } from "@playwright/test"
import { json, mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

const port = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
const endpoint = (pathname: string) => (url: URL) => url.port === port && url.pathname === pathname

test("composer settings only enable billing after explicit save and restore the selected model on reload", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1280, height: 880 })
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  let preference: { mode: string; model?: string; variant?: string } | undefined
  const patches: unknown[] = []
  let generated = 0
  let reads = 0
  await page.route(endpoint("/global/config"), async (route) => {
    if (route.request().method() === "GET") {
      reads++
      return json(route, preference ? { composer_suggestions: preference } : {})
    }
    const patch = route.request().postDataJSON()
    patches.push(patch)
    preference = { ...preference, ...patch.composer_suggestions }
    return json(route, { composer_suggestions: preference })
  })
  await page.route(
    (url) => url.pathname.endsWith("/composer-suggestion"),
    (route) => {
      generated++
      return json(route, {})
    },
  )
  await page.route(endpoint("/config/providers"), (route) => {
    if (new URL(route.request().url()).searchParams.get("purpose") !== "composer-suggestion") return route.fallback()
    const sample = fixture.provider.all[0]!.models["claude-opus-4-6"]!
    const hy4 = {
      ...sample,
      id: "hy4-flash-preview",
      name: "HY4Flash",
      api: { npm: "@ai-sdk/openai-compatible" },
      capabilities: { input: { text: true }, output: { text: true } },
      cost: { input: 0.15, output: 0.45, currency: "CNY", cache: { read: 0, write: 0 } },
      variants: { low: { reasoningEffort: "low" }, high: { reasoningEffort: "high" }, extra: { thinkingBudget: 256 } },
    }
    return json(route, {
      default: {},
      providers: [
        {
          id: "opencode-go",
          name: "OpenCode Go",
          models: {
            [hy4.id]: hy4,
            unsupported: { ...hy4, id: "unsupported", name: "Unsupported", cost: { ...hy4.cost, output: 100_000 } },
          },
        },
      ],
    })
  })
  async function open() {
    await page.goto("/v2.html")
    await page.locator('[data-action="open-settings"]').click()
    await page.locator('[data-section="general"]').click()
  }
  await open()
  const row = page.locator('[data-setting="composer-next-step"]')
  const mode = row.locator("select")
  const model = page.locator('[data-setting="composer-next-step-model"]')
  const picker = model.locator('[data-component="model-effort-picker"]')
  const choose = model.locator('[data-action="choose-composer-model"]')
  const save = model.locator('[data-action="save-composer-model"]')
  await expect(mode).toBeEnabled()
  await expect(mode).toHaveValue("rules")
  await expect(model).toHaveCount(0)
  if (process.env.REDCODE_E2E_CAPTURE_COMPOSER === "1") {
    await page.locator(".gui-v2-settings").screenshot({ path: info.outputPath("RedSpace-下一步联想-仅规则.png") })
  }
  await mode.selectOption("model")
  await expect(model).toBeVisible()
  await expect(save).toBeDisabled()
  expect(patches).toHaveLength(0)
  await choose.click()
  const search = picker.getByRole("searchbox")
  await search.fill("Unsupported")
  await expect(picker.locator("[data-model-id]")).toHaveCount(0)
  await search.fill("HY4Flash")
  await picker.locator('[data-model-id="hy4-flash-preview"]').click()
  await expect(choose).toContainText("HY4Flash")
  const thumb = picker.locator('[data-slot="effort-slider-v2-thumb"]')
  await expect(thumb).toBeVisible()
  await thumb.press("End")
  await expect(choose).toContainText("high")
  await thumb.press("Home")
  await expect(choose).toContainText("low")
  expect(patches).toHaveLength(0)
  if (process.env.REDCODE_E2E_CAPTURE_COMPOSER === "1") {
    await page.locator(".gui-v2-settings").screenshot({ path: info.outputPath("RedSpace-下一步联想-模型档位.png") })
  }
  await page.keyboard.press("Escape")
  await save.click()
  await expect
    .poll(() => patches)
    .toEqual([{ composer_suggestions: { mode: "model", model: "opencode-go/hy4-flash-preview", variant: "low" } }])
  await expect(save).toBeDisabled()
  await expect.poll(() => reads).toBeGreaterThan(1)
  await open()
  await expect(mode).toHaveValue("model")
  await expect(choose).toContainText("HY4Flash")
  await expect(choose).toContainText("low")
  await expect(save).toBeDisabled()
  if (process.env.REDCODE_E2E_CAPTURE_COMPOSER === "1") {
    await page.locator(".gui-v2-settings").screenshot({ path: info.outputPath("RedSpace-下一步联想-独立模型.png") })
  }
  await mode.selectOption("off")
  await expect.poll(() => patches.at(-1)).toEqual({ composer_suggestions: { mode: "off" } })
  await expect(mode).toBeEnabled()
  await expect(model).toHaveCount(0)
  await mode.selectOption("rules")
  await expect.poll(() => patches.at(-1)).toEqual({ composer_suggestions: { mode: "rules" } })
  await expect(model).toHaveCount(0)
  expect(generated).toBe(0)
})
