/*
 * 服务页的独立文案：服务端状态、升级、实例重启与只读诊断。
 * 单独一份是为了支持 {version} / {error} / {count} 这类参数。
 * 语言取自 strings.ts 导出的 guiV2Locale。
 */
import type { GuiV2Locale } from "./strings"
import { guiV2Locale } from "./strings"

const en = {
  title: "Service",
  hint: "The server this window is connected to: its version, maintenance actions and read-only diagnostics.",
  "status.title": "Server status",
  "status.version": "Version",
  "status.health": "Health",
  "status.healthy": "Healthy",
  "status.unhealthy": "Not answering",
  "status.unavailable": "Couldn't read the server status.",
  "status.refresh": "Refresh",
  "maintenance.title": "Maintenance",
  "upgrade.label": "Upgrade the server",
  "upgrade.hint": "Upgrades the RedCode installation this server runs from. Desktop builds may still need their own update.",
  "upgrade.action": "Upgrade to latest",
  "upgrade.busy": "Upgrading…",
  "upgrade.done": "Upgraded to {version}.",
  "upgrade.failed": "Upgrade failed: {error}",
  "upgrade.failedUnknown": "Upgrade failed.",
  "restart.label": "Restart this workspace",
  "restart.hint": "Releases the running instance for this directory. Sessions reconnect on the next request.",
  "restart.action": "Restart instance",
  "restart.confirm": "Click again to restart",
  "restart.busy": "Restarting…",
  "restart.done": "Instance released.",
  "restart.failed": "Couldn't restart the instance.",
  "diagnostics.title": "Diagnostics",
  "diagnostics.hint": "Read-only view of what this workspace currently has running.",
  "diagnostics.lsp": "Language servers",
  "diagnostics.formatter": "Formatters",
  "diagnostics.count": "{count} items",
  "diagnostics.empty": "Nothing running here.",
  "diagnostics.loading": "Loading…",
  "diagnostics.failed": "Couldn't read this list.",
  "lsp.connected": "connected",
  "lsp.error": "error",
  "formatter.enabled": "enabled",
  "formatter.disabled": "disabled",
} as const

export type SettingsServiceKey = keyof typeof en

const zh: Record<SettingsServiceKey, string> = {
  title: "服务",
  hint: "当前连接的服务器：版本、维护操作和只读诊断。",
  "status.title": "服务器状态",
  "status.version": "版本",
  "status.health": "健康",
  "status.healthy": "正常",
  "status.unhealthy": "无响应",
  "status.unavailable": "没能读取服务器状态。",
  "status.refresh": "刷新",
  "maintenance.title": "维护",
  "upgrade.label": "升级服务器",
  "upgrade.hint": "升级这台服务器所运行的 RedCode 安装。桌面版可能仍需单独更新。",
  "upgrade.action": "升级到最新版",
  "upgrade.busy": "正在升级…",
  "upgrade.done": "已升级到 {version}。",
  "upgrade.failed": "升级失败：{error}",
  "upgrade.failedUnknown": "升级失败。",
  "restart.label": "重启当前工作区",
  "restart.hint": "释放当前目录的运行实例，下次请求时会重新建立，会话自动重连。",
  "restart.action": "重启实例",
  "restart.confirm": "再点一次重启",
  "restart.busy": "正在重启…",
  "restart.done": "实例已释放。",
  "restart.failed": "没能重启实例。",
  "diagnostics.title": "诊断",
  "diagnostics.hint": "只读展示当前工作区正在运行的东西。",
  "diagnostics.lsp": "语言服务器",
  "diagnostics.formatter": "格式化器",
  "diagnostics.count": "{count} 项",
  "diagnostics.empty": "这里没有在运行的东西。",
  "diagnostics.loading": "加载中…",
  "diagnostics.failed": "没能读取这份清单。",
  "lsp.connected": "已连接",
  "lsp.error": "出错",
  "formatter.enabled": "已启用",
  "formatter.disabled": "已停用",
}

const ja: Record<SettingsServiceKey, string> = {
  title: "サービス",
  hint: "このウィンドウが接続しているサーバー: バージョン、メンテナンス操作、読み取り専用の診断。",
  "status.title": "サーバーの状態",
  "status.version": "バージョン",
  "status.health": "健全性",
  "status.healthy": "正常",
  "status.unhealthy": "応答なし",
  "status.unavailable": "サーバーの状態を読み取れませんでした。",
  "status.refresh": "更新",
  "maintenance.title": "メンテナンス",
  "upgrade.label": "サーバーを更新",
  "upgrade.hint": "このサーバーが実行されている RedCode のインストールを更新します。デスクトップ版は別途更新が必要な場合があります。",
  "upgrade.action": "最新版に更新",
  "upgrade.busy": "更新しています…",
  "upgrade.done": "{version} に更新しました。",
  "upgrade.failed": "更新に失敗しました: {error}",
  "upgrade.failedUnknown": "更新に失敗しました。",
  "restart.label": "このワークスペースを再起動",
  "restart.hint": "このディレクトリの実行中インスタンスを解放します。次のリクエストで再確立され、セッションは再接続します。",
  "restart.action": "インスタンスを再起動",
  "restart.confirm": "もう一度押すと再起動",
  "restart.busy": "再起動しています…",
  "restart.done": "インスタンスを解放しました。",
  "restart.failed": "インスタンスを再起動できませんでした。",
  "diagnostics.title": "診断",
  "diagnostics.hint": "このワークスペースで現在動いているものの読み取り専用表示。",
  "diagnostics.lsp": "言語サーバー",
  "diagnostics.formatter": "フォーマッター",
  "diagnostics.count": "{count} 件",
  "diagnostics.empty": "ここで動いているものはありません。",
  "diagnostics.loading": "読み込み中…",
  "diagnostics.failed": "この一覧を読み取れませんでした。",
  "lsp.connected": "接続済み",
  "lsp.error": "エラー",
  "formatter.enabled": "有効",
  "formatter.disabled": "無効",
}

const dictionaries: Record<GuiV2Locale, Record<SettingsServiceKey, string>> = { en, zh, ja }

export function settingsServiceT(key: SettingsServiceKey, params?: Record<string, string | number>) {
  const template = dictionaries[guiV2Locale][key]
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`))
}
