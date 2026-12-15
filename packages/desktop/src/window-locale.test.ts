import { expect, test } from "bun:test"
import { detectLocale } from "../../app/src/i18n/locale"
import { preloadLocale, windowLocaleArgs } from "./window-locale"

test("V2 picks the Electron-only language before loading its dictionaries on a Chinese OS", async () => {
  const values = new Map([["RedCode.global.dat:language", '{"locale":"ja"}']])
  const args = windowLocaleArgs((name, key) => values.get(`${name}:${key}`))
  expect(args).toEqual(["--redspace-locale=en"])

  const original = Object.getOwnPropertyDescriptors(globalThis)
  try {
    Object.assign(globalThis, {
      navigator: { languages: ["zh-CN"] },
      localStorage: { getItem: () => null },
      api: undefined,
    })
    expect(detectLocale()).toBe("zh")
    Object.assign(globalThis, { api: { initialLocale: preloadLocale(["--redspace-computer-use", ...args]) } })
    expect(detectLocale()).toBe("en")
    const { guiV2Locale, t } = await import("../../app/src/gui-v2/strings")
    expect(guiV2Locale).toBe("en")
    expect(t("nav.label")).toBe("Workspaces")
  } finally {
    for (const name of ["navigator", "localStorage", "api"]) {
      if (original[name]) Object.defineProperty(globalThis, name, original[name])
      else Reflect.deleteProperty(globalThis, name)
    }
  }
})

test("window locale respects the current record, legacy storage and malformed preferences", () => {
  expect(windowLocaleArgs(() => ({ locale: "zh" }))).toEqual(["--redspace-locale=zh"])
  expect(windowLocaleArgs((_, key) => (key === "language.v1" ? '{"locale":"zht"}' : null))).toEqual([
    "--redspace-locale=zh",
  ])
  expect(windowLocaleArgs(() => "{bad")).toEqual([])
  expect(
    windowLocaleArgs(() => {
      throw Error("unreadable store")
    }),
  ).toEqual([])
  expect(preloadLocale(["--redspace-computer-use", "--redspace-locale=fr"])).toBeUndefined()
})
