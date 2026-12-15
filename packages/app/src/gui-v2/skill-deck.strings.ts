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

const dictionaries: Record<GuiV2Locale, Record<SkillDeckKey, string>> = { en, zh }

export function skillDeckT(key: SkillDeckKey, params?: Record<string, string | number>) {
  const template = dictionaries[guiV2Locale][key]
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`))
}
