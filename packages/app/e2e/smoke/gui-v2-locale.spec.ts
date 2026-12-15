import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

for (const [saved, languages, expected] of [
  ["ja", ["zh-CN"], "en"],
  ["ja-JP", ["zh-CN"], "en"],
  ["zht", ["en-US"], "zh"],
  [undefined, ["ja-JP", "zh-CN"], "zh"],
  [undefined, ["ja-JP"], "en"],
] as const) {
  test(`settings and Side Chat use ${expected} with ${saved ?? "no preference"} saved and browser languages ${languages}`, async ({
    page,
  }) => {
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.addInitScript(
      ({ saved, languages }) => {
        Object.defineProperty(navigator, "languages", { value: languages })
        if (saved) localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: saved }))
      },
      { saved, languages },
    )
    await mockRedCodeServer(page, { ...fixture, pageMessages })
    await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)

    const zh = expected === "zh"
    await expect(page.locator("html")).toHaveAttribute("lang", expected)
    await expect(page.locator('[data-action="open-settings"]')).toHaveAccessibleName(zh ? "设置" : "Settings")
    await page.getByRole("button", { name: zh ? "打开侧聊" : "Open Side Chat" }).click()
    await expect(page.getByRole("textbox", { name: zh ? "在侧聊中提问" : "Ask in Side Chat" })).toBeVisible()
    if (saved) {
      const value = await page.evaluate(() => localStorage.getItem("RedCode.global.dat:language"))
      expect(JSON.parse(value!).locale).toBe(expected)
    }
    expect(errors).toEqual([])
  })
}
