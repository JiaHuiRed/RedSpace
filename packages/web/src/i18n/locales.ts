// 英文文档位于根路径，中文文档使用 zh-cn 前缀。
export const docsLocale = ["zh-cn"] as const

export type DocsLocale = (typeof docsLocale)[number]

export const locale = ["root", ...docsLocale] as const

export type Locale = (typeof locale)[number]

export const localeAlias = {
  en: "root",
  root: "root",
  zh: "zh-cn",
  "zh-cn": "zh-cn",
  // 繁中不再单独出文档，统一回落简体
  zht: "zh-cn",
  "zh-tw": "zh-cn",
} as const satisfies Record<string, Locale>

function parse(input: string) {
  let decoded = ""
  try {
    decoded = decodeURIComponent(input)
  } catch {
    return null
  }

  const value = decoded.trim().toLowerCase()
  if (!value) return null
  return value
}

export function exactLocale(input: string) {
  const value = parse(input)
  if (!value) return null
  if (Object.hasOwn(localeAlias, value)) {
    return localeAlias[value as keyof typeof localeAlias]
  }

  return null
}

export function matchLocale(input: string) {
  const value = parse(input)
  if (!value) return null

  // 简繁一律走 zh-cn
  if (value.startsWith("zh")) return "zh-cn"

  if (value === "root" || value.startsWith("en")) return "root"
  return null
}
