/*
 * MCP 设置组的独立文案：运行时状态按目录读取，连接/断开只作用于当前实例。
 * 语言取自 strings.ts 导出的 guiV2Locale。
 */
import type { GuiV2Locale } from "./strings"
import { guiV2Locale } from "./strings"

const en = {
  hint: "Runtime state is read from the current directory. Startup switches are saved to the config; connect and disconnect only affect the running instance.",
  "status.connected": "Connected",
  "status.disabled": "Disabled",
  "status.connecting": "Connecting",
  "status.deferred": "Deferred",
  "status.failed": "Failed",
  "status.needs_auth": "Needs authentication",
  "status.needs_client_registration": "Needs client registration",
  "action.connect": "Connect now",
  "action.disconnect": "Disconnect",
  "action.connecting": "Connecting…",
  "action.disconnecting": "Disconnecting…",
  "action.connectFailed": "Couldn't connect to {name}.",
  "action.disconnectFailed": "Couldn't disconnect {name}.",
  "config.enabled": "Starts enabled",
  "config.disabled": "Starts disabled",
  "config.enable": "Enable at startup",
  "config.disable": "Disable at startup",
} as const

export type SettingsMcpKey = keyof typeof en

const zh: Record<SettingsMcpKey, string> = {
  hint: "运行状态按当前目录读取。随启动开关写入配置文件；立即连接/断开只作用于当前运行实例。",
  "status.connected": "已连接",
  "status.disabled": "已停用",
  "status.connecting": "连接中",
  "status.deferred": "按需连接",
  "status.failed": "连接失败",
  "status.needs_auth": "需要授权",
  "status.needs_client_registration": "需要客户端注册",
  "action.connect": "立即连接",
  "action.disconnect": "断开",
  "action.connecting": "正在连接…",
  "action.disconnecting": "正在断开…",
  "action.connectFailed": "「{name}」连接失败。",
  "action.disconnectFailed": "「{name}」断开失败。",
  "config.enabled": "随启动启用",
  "config.disabled": "随启动停用",
  "config.enable": "设为随启动启用",
  "config.disable": "设为随启动停用",
}

const ja: Record<SettingsMcpKey, string> = {
  hint: "実行状態は現在のディレクトリから読み取ります。起動時のスイッチは設定に保存され、今すぐ接続/切断は実行中のインスタンスにのみ作用します。",
  "status.connected": "接続済み",
  "status.disabled": "無効",
  "status.connecting": "接続中",
  "status.deferred": "遅延接続",
  "status.failed": "接続失敗",
  "status.needs_auth": "認証が必要",
  "status.needs_client_registration": "クライアント登録が必要",
  "action.connect": "今すぐ接続",
  "action.disconnect": "切断",
  "action.connecting": "接続しています…",
  "action.disconnecting": "切断しています…",
  "action.connectFailed": "「{name}」に接続できませんでした。",
  "action.disconnectFailed": "「{name}」から切断できませんでした。",
  "config.enabled": "起動時に有効",
  "config.disabled": "起動時に無効",
  "config.enable": "起動時に有効にする",
  "config.disable": "起動時に無効にする",
}

const dictionaries: Record<GuiV2Locale, Record<SettingsMcpKey, string>> = { en, zh, ja }

export function settingsMcpT(key: SettingsMcpKey, params?: Record<string, string | number>) {
  const template = dictionaries[guiV2Locale][key]
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`))
}
