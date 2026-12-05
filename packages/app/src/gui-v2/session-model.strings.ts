/*
 * SessionModelPicker 的独立文案：V2 外壳按需加载，不与 V1 的整份字典或全局 strings 混用。
 * 文案沿用 V1 词典里同名条目的现有译文（对话框标签、额度窗口、多账号提示），语言取自
 * strings.ts 导出的 guiV2Locale。
 */
import type { GuiV2Locale } from "./strings"
import { guiV2Locale } from "./strings"

const en = {
  "provider.recommended": "Recommended",
  "provider.custom": "Custom",
  "section.recent": "Recent",
  "section.allProviders": "All providers",
  "action.manage": "Manage models",
  "action.connect": "Connect provider",
  "title.select": "Select model",
  "section.models": "Models",
  "section.empty": "No model results",
  "action.default": "Default model",
  "effort.label": "Thinking effort",
  "effort.title": "Reasoning effort",
  "tag.free": "Free",
  "tag.latest": "Latest",
  "quota.title": "{provider} · Model quota",
  "quota.window.primary": "Primary window",
  "quota.window.secondary": "Secondary window",
  "quota.window.monthly": "Monthly",
  "quota.window.reserve": "Reserve window",
  "quota.used": "Used {percent}% · {rest}% left",
  "quota.empty": "No plan quota data yet",
  "quota.multiAccount": "Quota spans multiple accounts — see Context panel",
} as const

export type SessionModelKey = keyof typeof en

const zh: Record<SessionModelKey, string> = {
  "provider.recommended": "推荐",
  "provider.custom": "自定义",
  "section.recent": "最近使用",
  "section.allProviders": "全部供应商",
  "action.manage": "管理模型",
  "action.connect": "连接提供商",
  "title.select": "选择模型",
  "section.models": "模型",
  "section.empty": "未找到模型",
  "action.default": "默认模型",
  "effort.label": "思考强度",
  "effort.title": "推理档",
  "tag.free": "免费",
  "tag.latest": "最新",
  "quota.title": "{provider} · 模型额度",
  "quota.window.primary": "5小时额度",
  "quota.window.secondary": "周额度",
  "quota.window.monthly": "月额度",
  "quota.window.reserve": "备用窗口",
  "quota.used": "已用 {percent}% · 剩余 {rest}%",
  "quota.empty": "暂无套餐额度数据",
  "quota.multiAccount": "多账号额度，详见上下文面板",
}

const ja: Record<SessionModelKey, string> = {
  "provider.recommended": "推奨",
  "provider.custom": "カスタム",
  "section.recent": "最近使用",
  "section.allProviders": "すべてのプロバイダー",
  "action.manage": "モデルを管理",
  "action.connect": "プロバイダーに接続",
  "title.select": "モデルを選択",
  "section.models": "モデル",
  "section.empty": "モデルが見つかりません",
  "action.default": "既定のモデル",
  "effort.label": "思考強度",
  "effort.title": "推論レベル",
  "tag.free": "無料",
  "tag.latest": "最新",
  "quota.title": "{provider} · モデル枠",
  "quota.window.primary": "プライマリ枠",
  "quota.window.secondary": "セカンダリ枠",
  "quota.window.monthly": "月間枠",
  "quota.window.reserve": "予備枠",
  "quota.used": "使用 {percent}% · 残り {rest}%",
  "quota.empty": "プラン枠のデータはまだありません",
  "quota.multiAccount": "複数アカウントの枠があります — コンテキストパネルを確認",
}

const dictionaries: Record<GuiV2Locale, Record<SessionModelKey, string>> = { en, zh, ja }

export const sessionModelIntl: Record<GuiV2Locale, string> = {
  en: "en",
  zh: "zh-Hans",
  ja: "ja",
}

export function sessionModelT(key: SessionModelKey, params?: Record<string, string | number>) {
  const template = dictionaries[guiV2Locale][key]
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`))
}
