import { afterEach, expect, test } from "bun:test"
import { initI18n, localeFromStored, setLocale, t } from "./index"

afterEach(() => setLocale("en"))

test("localeFromStored reads the app language from the shared store", () => {
  expect(localeFromStored('{"locale":"zh"}')).toBe("zh")
  // 历史 zht 与 app language.tsx 一样降级到简体
  expect(localeFromStored('{"locale":"zht"}')).toBe("zh")
  expect(localeFromStored("ja")).toBe("en")
  expect(localeFromStored('{"locale":"ja-JP"}')).toBe("en")
  expect(localeFromStored({ locale: "zh-CN" })).toBe("zh")
  expect(localeFromStored(null)).toBeNull()
  expect(localeFromStored("fr")).toBeNull()
})

test("local sidecar name follows the selected locale", () => {
  setLocale("en")
  expect(t("desktop.server.local")).toBe("Local Server")

  setLocale("zh")
  expect(t("desktop.server.local")).toBe("本机服务器")
})

test("initI18n reads the same current/legacy store the app persists to", async () => {
  const calls: string[] = []
  const original = globalThis.window
  globalThis.window = {
    api: {
      storeGet: async (name: string, key: string) => {
        calls.push(`${name}:${key}`)
        if (name === "default.dat" && key === "language.v1") return '{"locale":"ja"}'
        return null
      },
    },
  } as unknown as Window & typeof globalThis

  try {
    setLocale("zh")
    await expect(initI18n()).resolves.toBe("en")
    expect(t("desktop.server.local")).toBe("Local Server")
    expect(calls).toEqual(["RedCode.global.dat:language", "default.dat:language.v1"])
  } finally {
    globalThis.window = original
  }
})
