/*
 * SkillDeck 的独立文案；语言取自 strings.ts 导出的 guiV2Locale。
 */
import type { GuiV2Locale } from "./strings"
import { guiV2Locale } from "./strings"

const en = {
  title: "Skills",
  search: "Search skills…",
  all: "All",
  recent: "Recent",
  favorites: "Favorites",
  loaded: "Loaded in this session",
  empty: "No matching skills.",
  insert: "Insert",
  favorite: "Favorite",
  favorited: "Favorited",
  close: "Close skills",
  hint: "Insert a skill command, review it, then send.",
  draft: "Send or clear the current draft before inserting a skill.",
} as const

export type SkillDeckKey = keyof typeof en

const zh: Record<SkillDeckKey, string> = {
  title: "技能",
  search: "搜索技能…",
  all: "全部",
  recent: "最近选择",
  favorites: "收藏",
  loaded: "本会话已装载",
  empty: "没有匹配的技能。",
  insert: "插入",
  favorite: "收藏",
  favorited: "已收藏",
  close: "关闭技能面板",
  hint: "插入技能命令，检查后再发送。",
  draft: "请先发送或清空当前草稿，再插入技能命令。",
}

const ja: Record<SkillDeckKey, string> = {
  title: "スキル",
  search: "スキルを検索…",
  all: "すべて",
  recent: "最近選択したスキル",
  favorites: "お気に入り",
  loaded: "このセッションで読み込み済み",
  empty: "一致するスキルがありません。",
  insert: "挿入",
  favorite: "お気に入り",
  favorited: "お気に入り済み",
  close: "スキルパネルを閉じる",
  hint: "スキルコマンドを挿入します。送信前に内容を確認してください。",
  draft: "スキルコマンドを挿入する前に、現在の下書きを送信するか消去してください。",
}

const dictionaries: Record<GuiV2Locale, Record<SkillDeckKey, string>> = { en, zh, ja }

export function skillDeckT(key: SkillDeckKey, params?: Record<string, string | number>) {
  const template = dictionaries[guiV2Locale][key]
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`))
}
