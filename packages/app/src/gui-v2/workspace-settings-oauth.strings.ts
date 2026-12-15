/*
 * Provider connect/disconnect copy for the V2 settings pane. Owned here so the
 * OAuth overlay ships with the V2 shell instead of depending on the V1 dialog
 * dictionary; the locale helper still comes from strings.ts.
 */
import type { GuiV2Locale } from "./strings"
import { guiV2Locale } from "./strings"

const en = {
  "connect.action": "Connect",
  "connect.title": "Connect provider",
  "picker.description": "Choose a provider to sign in with OAuth or an API key.",
  "picker.search": "Search providers",
  "picker.searchPlaceholder": "Provider name or id",
  "picker.connect": "Connect",
  "picker.empty": "No matching providers.",
  "picker.failed": "Couldn't load the provider directory.",
  "picker.retry": "Retry",
  "picker.loading": "Loading providers…",
  back: "Back",
  close: "Close",
  "method.description": "Choose how to sign in to {provider}.",
  "method.apiKey": "API key",
  continue: "Continue",
  "apiKey.description": "Enter the API key for {provider}.",
  "apiKey.label": "{provider} API key",
  "apiKey.placeholder": "Paste your API key",
  "apiKey.required": "An API key is required.",
  "apiKey.save": "Save key",
  "oauth.openLink": "Open authorization page",
  "oauth.code.visit": "Open the authorization page for {provider}, then paste the code it shows.",
  "oauth.code.label": "{method} authorization code",
  "oauth.code.placeholder": "Paste the authorization code",
  "oauth.code.required": "An authorization code is required.",
  "oauth.code.invalid": "The authorization code was rejected.",
  "oauth.code.submit": "Submit code",
  "oauth.auto.visit": "Open the authorization page for {provider} and enter the confirmation code below.",
  "oauth.confirmationCode": "Confirmation code",
  "oauth.waiting": "Waiting for authorization…",
  "status.pending": "Authorizing…",
  "status.failed": "Authorization failed: {error}",
  "request.failed": "Request failed.",
  connected: "{provider} connected.",
  "disconnect.action": "Disconnect",
  "disconnect.busy": "Disconnecting…",
  "disconnect.done": "{provider} disconnected.",
  "disconnect.failed": "Couldn't disconnect {provider}: {error}",
  "disconnect.environment": "Connected through environment variables.",
} as const

export type ProviderAuthKey = keyof typeof en

const zh: Record<ProviderAuthKey, string> = {
  "connect.action": "连接",
  "connect.title": "连接供应商",
  "picker.description": "选择一个供应商，通过 OAuth 或 API 密钥登录。",
  "picker.search": "搜索供应商",
  "picker.searchPlaceholder": "供应商名称或 ID",
  "picker.connect": "连接",
  "picker.empty": "没有匹配的供应商。",
  "picker.failed": "无法加载供应商目录。",
  "picker.retry": "重试",
  "picker.loading": "正在加载供应商…",
  back: "返回",
  close: "关闭",
  "method.description": "选择登录 {provider} 的方式。",
  "method.apiKey": "API 密钥",
  continue: "继续",
  "apiKey.description": "输入 {provider} 的 API 密钥。",
  "apiKey.label": "{provider} API 密钥",
  "apiKey.placeholder": "粘贴 API 密钥",
  "apiKey.required": "API 密钥为必填项。",
  "apiKey.save": "保存密钥",
  "oauth.openLink": "打开授权页面",
  "oauth.code.visit": "打开 {provider} 的授权页面，然后粘贴页面显示的授权码。",
  "oauth.code.label": "{method} 授权码",
  "oauth.code.placeholder": "粘贴授权码",
  "oauth.code.required": "授权码为必填项。",
  "oauth.code.invalid": "授权码无效。",
  "oauth.code.submit": "提交授权码",
  "oauth.auto.visit": "打开 {provider} 的授权页面，并输入下方确认码。",
  "oauth.confirmationCode": "确认码",
  "oauth.waiting": "等待授权…",
  "status.pending": "正在授权…",
  "status.failed": "授权失败：{error}",
  "request.failed": "请求失败。",
  connected: "{provider} 已连接。",
  "disconnect.action": "断开",
  "disconnect.busy": "正在断开…",
  "disconnect.done": "{provider} 已断开连接。",
  "disconnect.failed": "无法断开 {provider}：{error}",
  "disconnect.environment": "通过环境变量连接。",
}

const dictionaries: Record<GuiV2Locale, Record<ProviderAuthKey, string>> = { en, zh }

export function oauthT(key: ProviderAuthKey, params?: Record<string, string | number>) {
  const template = dictionaries[guiV2Locale][key]
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`))
}
