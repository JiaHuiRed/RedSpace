export const LOCALES = ["en", "zh"] as const
export type Locale = (typeof LOCALES)[number]

function languageCode(value: unknown) {
  if (typeof value !== "string") return
  const [code] = value.trim().toLowerCase().split(/[-_]/, 1)
  return code === "zht" ? "zh" : code
}

// 旧版同时写过语言代码和 { locale }，桌面存储还可能直接返回未序列化的对象。
function decode(value: unknown): unknown {
  if (typeof value !== "string" || !/^\s*["{]/.test(value)) return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

export function parseStoredLocale(value: unknown): Locale | undefined {
  const stored = decode(value)
  const code = languageCode(stored && typeof stored === "object" && "locale" in stored ? stored.locale : stored)
  // 已选过的日语回退到英文，浏览器偏好列表中的日语则跳过并继续匹配。
  if (code === "ja") return "en"
  return LOCALES.find((locale) => locale === code)
}

export function browserLocale(): Locale {
  if (typeof navigator !== "object") return "en"
  const languages = navigator.languages?.length ? navigator.languages : [navigator.language]
  for (const language of languages) {
    const code = languageCode(language)
    const match = LOCALES.find((locale) => locale === code)
    if (match) return match
  }
  return "en"
}

export function detectLocale(): Locale {
  const initial = (globalThis as { api?: { initialLocale?: Locale } }).api?.initialLocale
  if (initial && LOCALES.includes(initial)) return initial
  try {
    if (typeof localStorage === "object") {
      const current = localStorage.getItem("RedCode.global.dat:language")
      const locale = parseStoredLocale(current ?? localStorage.getItem("language.v1"))
      if (locale) return locale
    }
  } catch {
    // 禁用本地存储时仍可用浏览器偏好启动。
  }
  return browserLocale()
}
