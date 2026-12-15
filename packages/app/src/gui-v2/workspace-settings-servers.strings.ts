/*
 * SettingsServers 的独立文案：V2 外壳按需加载，不与 V1 的整份字典或全局 strings 混用。
 * 语言取自 strings.ts 导出的 guiV2Locale。
 */
import type { GuiV2Locale } from "./strings"
import { guiV2Locale } from "./strings"

const en = {
  title: "Servers",
  hint: "Switch the server this window talks to, keep saved connections, and choose the startup default.",
  "list.title": "Saved servers",
  "list.hint": "The current connection and the startup default are marked separately.",
  empty: "No saved servers yet. Add one below.",
  add: "Add server",
  "badge.current": "Current",
  "badge.default": "Default",
  "state.checking": "Checking…",
  "state.online": "Online",
  "state.offline": "Unreachable",
  "action.activate": "Switch",
  "action.activating": "Switching…",
  "action.makeDefault": "Set as default",
  "action.clearDefault": "Clear default",
  "action.edit": "Edit",
  "action.remove": "Delete",
  "action.confirmRemove": "Click again to delete",
  "form.addTitle": "Add server",
  "form.editTitle": "Edit server",
  "form.url": "Address",
  "form.urlPlaceholder": "http://localhost:4097",
  "form.name": "Name",
  "form.namePlaceholder": "Optional",
  "form.username": "Username",
  "form.usernamePlaceholder": "redcode",
  "form.password": "Password",
  "form.passwordPlaceholder": "Optional",
  "form.hint": "The server is health-checked before the connection is saved.",
  "form.submit": "Check and save",
  "form.checking": "Checking…",
  "form.cancel": "Cancel",
  "form.invalidUrl": "Enter a server address.",
  "form.unreachable": "The server did not answer the health check. Nothing was saved.",
  "form.checkFailed": "Couldn't finish the health check. Nothing was saved.",
  "error.save": "Couldn't save the server settings. The current connection is unchanged.",
  "error.activate": "Couldn't switch to {server}. The current server is unchanged.",
  "error.unhealthy": "{server} is unreachable and wasn't switched to.",
} as const

export type SettingsServersKey = keyof typeof en

const zh: Record<SettingsServersKey, string> = {
  title: "服务器",
  hint: "管理这个窗口连接的服务器、保存的地址和启动默认项。",
  "list.title": "已保存的服务器",
  "list.hint": "当前连接和启动默认分别标记，互不代替。",
  empty: "还没有保存的服务器，可以在下面添加。",
  add: "添加服务器",
  "badge.current": "当前",
  "badge.default": "默认",
  "state.checking": "检查中…",
  "state.online": "在线",
  "state.offline": "无法连接",
  "action.activate": "切换",
  "action.activating": "正在切换…",
  "action.makeDefault": "设为默认",
  "action.clearDefault": "取消默认",
  "action.edit": "编辑",
  "action.remove": "删除",
  "action.confirmRemove": "再点一次删除",
  "form.addTitle": "添加服务器",
  "form.editTitle": "编辑服务器",
  "form.url": "地址",
  "form.urlPlaceholder": "http://localhost:4097",
  "form.name": "名称",
  "form.namePlaceholder": "可选",
  "form.username": "用户名",
  "form.usernamePlaceholder": "redcode",
  "form.password": "密码",
  "form.passwordPlaceholder": "可选",
  "form.hint": "保存前会先做健康检查。",
  "form.submit": "检查并保存",
  "form.checking": "正在检查…",
  "form.cancel": "取消",
  "form.invalidUrl": "请输入服务器地址。",
  "form.unreachable": "服务器没有通过健康检查，未保存。",
  "form.checkFailed": "健康检查未能完成，未保存。",
  "error.save": "服务器设置未能保存，当前连接未变。",
  "error.activate": "没能切换到 {server}，当前连接未变。",
  "error.unhealthy": "{server} 无法连接，已取消切换。",
}

const dictionaries: Record<GuiV2Locale, Record<SettingsServersKey, string>> = { en, zh }

export function settingsServersT(key: SettingsServersKey, params?: Record<string, string | number>) {
  const template = dictionaries[guiV2Locale][key]
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`))
}
