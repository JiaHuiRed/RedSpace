import { expect, test } from "bun:test"

const key = "RedCode.global.dat:language"

for (const [stored, languages, expected] of [
  ["ja", ["zh-CN"], "en"],
  ["ja-JP", ["zh-CN"], "en"],
  ["zht", ["en-US"], "zh"],
  [undefined, ["ja-JP", "zh-CN", "en-US"], "zh"],
  [undefined, ["ja-JP"], "en"],
] as const) {
  test(`V2 starts in ${expected} with ${stored ?? "no preference"} saved and browser languages ${languages}`, async () => {
    const previous = localStorage.getItem(key)
    const descriptor = Object.getOwnPropertyDescriptor(navigator, "languages")
    try {
      if (stored) localStorage.setItem(key, JSON.stringify({ locale: stored }))
      else localStorage.removeItem(key)
      Object.defineProperty(navigator, "languages", { configurable: true, value: languages })

      // V2 chooses its dictionary once at module load. Isolate each startup from the module cache.
      const { guiV2Locale, t }: typeof import("./strings") = await import(`./strings.ts?${stored}-${languages}`)
      expect(guiV2Locale).toBe(expected)
      expect(t("nav.home")).toBe(expected === "zh" ? "首页" : "Home")
    } finally {
      if (descriptor) Object.defineProperty(navigator, "languages", descriptor)
      else Reflect.deleteProperty(navigator, "languages")
      if (previous === null) localStorage.removeItem(key)
      else localStorage.setItem(key, previous)
    }
  })
}
