// GUI V2 右栏飞行记录仪的外壳文案：只覆盖本面板自己的按钮，正文沿用 V1 的 flightRecorder.global 字典。
import { guiV2Locale, type GuiV2Locale } from "./strings"

const en = {
  "pane.close": "Close flight recorder",
} as const

export type FlightRecorderPaneKey = keyof typeof en

const zh: Record<FlightRecorderPaneKey, string> = {
  "pane.close": "关闭飞行记录仪",
}

const ja: Record<FlightRecorderPaneKey, string> = {
  "pane.close": "フライトレコーダーを閉じる",
}

const dictionaries: Record<GuiV2Locale, Record<FlightRecorderPaneKey, string>> = { en, zh, ja }

export function flightRecorderPaneT(key: FlightRecorderPaneKey) {
  return dictionaries[guiV2Locale][key]
}
