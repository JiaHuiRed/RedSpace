/*
 * 首页会话看板的独立文案：V2 外壳按需加载，不与 V1 的整份字典混用。
 * 分组状态名（待授权/待回答/运行中）沿用 workbench-home-data 的 workbenchLabels，
 * 这里只收看板自身的框架文案。
 */
import type { GuiV2Locale } from "./strings"
import { guiV2Locale } from "./strings"

const en = {
  title: "Session board",
  working: "Working",
  attention: "Needs attention",
  idle: "Idle",
  empty: "Nothing here",
  hidden: "{count} more hidden",
  expand: "Show all",
  collapse: "Show fewer",
  archived: "Archived",
  archive: "Archive",
  restore: "Restore",
  open: "Open session",
  waiting: "Loading…",
  loadError: "Could not read the session board.",
  archivedError: "Could not read archived sessions.",
  archivedEmpty: "No archived sessions yet.",
  retry: "Retry",
  actionError: "That action did not complete. Try again.",
} as const

export type WorkbenchHomeBoardKey = keyof typeof en

const zh: Record<WorkbenchHomeBoardKey, string> = {
  title: "会话看板",
  working: "工作中",
  attention: "需关注",
  idle: "空闲",
  empty: "暂无会话",
  hidden: "还有 {count} 条未显示",
  expand: "展开全部",
  collapse: "收起",
  archived: "已归档",
  archive: "归档",
  restore: "恢复",
  open: "进入会话",
  waiting: "加载中…",
  loadError: "会话看板读取失败。",
  archivedError: "已归档会话读取失败。",
  archivedEmpty: "还没有已归档会话。",
  retry: "重试",
  actionError: "操作没有完成，请重试。",
}

const ja: Record<WorkbenchHomeBoardKey, string> = {
  title: "セッションボード",
  working: "作業中",
  attention: "要確認",
  idle: "待機中",
  empty: "ここにはありません",
  hidden: "さらに {count} 件あります",
  expand: "すべて表示",
  collapse: "折りたたむ",
  archived: "アーカイブ",
  archive: "保管",
  restore: "戻す",
  open: "セッションを開く",
  waiting: "読み込み中…",
  loadError: "セッションボードを読み込めませんでした。",
  archivedError: "アーカイブ済みセッションを読み込めませんでした。",
  archivedEmpty: "アーカイブ済みのセッションはまだありません。",
  retry: "再試行",
  actionError: "操作を完了できませんでした。もう一度お試しください。",
}

const dictionaries: Record<GuiV2Locale, Record<WorkbenchHomeBoardKey, string>> = { en, zh, ja }

export function workbenchHomeBoardT(key: WorkbenchHomeBoardKey, params?: Record<string, string | number>) {
  const template = dictionaries[guiV2Locale][key]
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`))
}
