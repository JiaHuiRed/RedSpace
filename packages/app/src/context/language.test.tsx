import { expect, test } from "bun:test"
import { render } from "solid-js/web"
import { createSettingsPlatform } from "@/gui-v2/workspace-settings-platform"
import { PersistTesting } from "@/utils/persist"
import { LanguageProvider, loadLocaleDict, useLanguage } from "./language"
import { PlatformProvider } from "./platform"

const key = "RedCode.global.dat:language"

for (const [storage, saved, expected] of [
  [key, "ja", "en"],
  ["language.v1", "ja-JP", "en"],
  [key, "zht", "zh"],
] as const) {
  test(`LanguageProvider migrates ${saved} to ${expected} and offers only English and Chinese`, async () => {
    await loadLocaleDict(expected)
    localStorage.setItem(storage, JSON.stringify({ locale: saved }))
    const previous = document.documentElement.lang
    const mounted = Promise.withResolvers<ReturnType<typeof useLanguage>>()
    function Probe() {
      mounted.resolve(useLanguage())
      return null
    }
    const dispose = render(
      () => (
        <PlatformProvider value={createSettingsPlatform(undefined)}>
          <LanguageProvider>
            <Probe />
          </LanguageProvider>
        </PlatformProvider>
      ),
      document.createElement("div"),
    )
    try {
      const language = await mounted.promise
      expect(language.locales).toEqual(["en", "zh"])
      expect(language.locales.map(language.label)).toEqual(["English", "简体中文"])
      expect(language.locale()).toBe(expected)
      expect(language.intl()).toBe(expected === "zh" ? "zh-Hans" : "en")
      expect(document.documentElement.lang).toBe(expected)
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ locale: expected })
      expect(localStorage.getItem("language.v1")).toBeNull()

      const next = expected === "zh" ? "en" : "zh"
      language.setLocale(next)
      expect(language.locale()).toBe(next)
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ locale: next })
    } finally {
      dispose()
      document.documentElement.lang = previous
      document.cookie = "oc_locale=; Path=/; Max-Age=0"
      PersistTesting.localStorageWithPrefix("RedCode.global.dat").removeItem("language")
      PersistTesting.localStorageDirect().removeItem("language.v1")
    }
  })
}
