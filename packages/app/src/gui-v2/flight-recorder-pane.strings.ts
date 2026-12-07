// GUI V2 右栏飞行记录仪的外壳文案：只覆盖本面板自己的按钮，正文沿用 V1 的 flightRecorder.global 字典。
import { guiV2Locale, type GuiV2Locale } from "./strings"

const en = {
  "pane.filters": "Filters",
  "pane.metrics": "Metric details",
  "pane.notes": "How to read these metrics",
} as const

export type FlightRecorderPaneKey = keyof typeof en

const zh: Record<FlightRecorderPaneKey, string> = {
  "pane.filters": "筛选条件",
  "pane.metrics": "指标明细",
  "pane.notes": "统计口径",
}

const ja: Record<FlightRecorderPaneKey, string> = {
  "pane.filters": "絞り込み",
  "pane.metrics": "指標の詳細",
  "pane.notes": "集計方法",
}

const dictionaries: Record<GuiV2Locale, Record<FlightRecorderPaneKey, string>> = { en, zh, ja }

export function flightRecorderPaneT(key: FlightRecorderPaneKey) {
  return dictionaries[guiV2Locale][key]
}
