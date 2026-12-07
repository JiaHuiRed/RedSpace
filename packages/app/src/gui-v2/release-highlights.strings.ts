/*
 * ReleaseHighlights 的独立文案：V2 外壳按需加载，不与 V1 的整份字典或全局 strings 混用。
 * 语言取自 strings.ts 导出的 guiV2Locale。
 */
import type { GuiV2Locale } from "./strings"
import { guiV2Locale } from "./strings"

const en = {
  "dialog.label": "Release highlights",
  "action.next": "Next",
  "action.getStarted": "Get started",
  "action.hideFuture": "Don't show these in the future",
  "dots": "Highlight {current} of {total}",
} as const

export type ReleaseHighlightsKey = keyof typeof en

const zh: Record<ReleaseHighlightsKey, string> = {
  "dialog.label": "发行说明",
  "action.next": "下一步",
  "action.getStarted": "开始",
  "action.hideFuture": "不再显示",
  dots: "第 {current} / {total} 条亮点",
}

const ja: Record<ReleaseHighlightsKey, string> = {
  "dialog.label": "リリースノート",
  "action.next": "次へ",
  "action.getStarted": "始める",
  "action.hideFuture": "今後表示しない",
  dots: "ハイライト {current} / {total}",
}

const dictionaries: Record<GuiV2Locale, Record<ReleaseHighlightsKey, string>> = { en, zh, ja }

export function releaseHighlightsT(key: ReleaseHighlightsKey, params?: Record<string, string | number>) {
  const template = dictionaries[guiV2Locale][key]
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`))
}
