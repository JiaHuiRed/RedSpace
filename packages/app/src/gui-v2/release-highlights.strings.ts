/*
 * ReleaseHighlights 的独立文案：V2 外壳按需加载，不与 V1 的整份字典或全局 strings 混用。
 * 语言取自 strings.ts 导出的 guiV2Locale。
 */
import { createTranslator } from "./strings"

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

export const releaseHighlightsT = createTranslator({ en, zh })
