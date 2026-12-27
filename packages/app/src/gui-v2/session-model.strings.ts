// 选择器和上下文胶囊共用额度窗口名称。
import { createTranslator } from "./strings"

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
  "quota.window.duration": "{duration} quota",
  "quota.window.d": "{count}d",
  "quota.window.h": "{count}h",
  "quota.window.m": "{count}m",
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
  "quota.window.duration": "{duration}额度",
  "quota.window.d": "{count} 天",
  "quota.window.h": "{count} 小时",
  "quota.window.m": "{count} 分钟",
  "quota.window.primary": "主窗口",
  "quota.window.secondary": "次窗口",
  "quota.window.monthly": "月额度",
  "quota.window.reserve": "备用窗口",
  "quota.used": "已用 {percent}% · 剩余 {rest}%",
  "quota.empty": "暂无套餐额度数据",
  "quota.multiAccount": "多账号额度，详见上下文面板",
}

export const sessionModelT = createTranslator({ en, zh })
