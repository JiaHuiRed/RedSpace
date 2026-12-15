import * as i18n from "@solid-primitives/i18n"
import { createSignal } from "solid-js"

import { browserLocale, parseStoredLocale, type Locale } from "../../../../app/src/i18n/locale"
// App 的中文词典由 LanguageProvider 按需加载，避免从桌面入口静态引入。
import { dict as appEn } from "../../../../app/src/i18n/en"
import { dict as desktopEn } from "./en"
import { dict as desktopZh } from "./zh"

export type { Locale } from "../../../../app/src/i18n/locale"

type RawDictionary = typeof appEn & typeof desktopEn
type Dictionary = i18n.Flatten<RawDictionary>

const base = i18n.flatten({ ...appEn, ...desktopEn })
const dictionaries: Record<Locale, Dictionary> = {
  en: base,
  zh: { ...base, ...i18n.flatten(desktopZh) },
}

const [locale, setLocaleSignal] = createSignal<Locale>(browserLocale())

const translate = i18n.translator(() => dictionaries[locale()], i18n.resolveTemplate)

export function t(key: keyof Dictionary, params?: Record<string, string | number>) {
  return translate(key, params)
}

export function setLocale(next: Locale) {
  setLocaleSignal(next)
}

// App 的语言设置与桌面外壳共用 RedCode.global.dat 的 language 键；
// 首次安装/旧版本还可能有 default.dat 里的 language.v1。
export function localeFromStored(value: unknown): Locale | null {
  return parseStoredLocale(value) ?? null
}

async function readStoredLocale(): Promise<Locale | null> {
  const current = await window.api.storeGet("RedCode.global.dat", "language").catch(() => null)
  const currentLocale = localeFromStored(current)
  if (currentLocale) return currentLocale
  // 与 Persist.global 的迁移顺序一致：当前值为空或无法解析时才看 legacy。
  const legacy = await window.api.storeGet("default.dat", "language.v1").catch(() => null)
  return localeFromStored(legacy)
}

let init: Promise<Locale> | undefined

export function initI18n(): Promise<Locale> {
  if (init) return init

  init = (async () => {
    const next = (await readStoredLocale()) ?? locale()
    setLocale(next)
    return next
  })().catch(() => locale())
  return init
}
