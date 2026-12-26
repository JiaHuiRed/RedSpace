/*
 * SkillDeck 的独立文案；语言取自 strings.ts 导出的 guiV2Locale。
 */
import type { GuiV2Locale } from "./strings"
import { guiV2Locale } from "./strings"

const en = {
  title: "Quick actions",
  command: "Commands",
  skill: "Skills",
  file: "Project files",
  retry: "Retry loading commands",
  args: "Use draft",
  preview: "Use your draft as arguments. You can undo before sending.",
  search: "Search commands and skills…",
  all: "All",
  recent: "Recent",
  favorites: "Favorites",
  loaded: "Loaded in this session",
  empty: "No matching actions.",
  insert: "Insert",
  favorite: "Favorite",
  favorited: "Favorited",
  close: "Close quick actions",
  hint: "Prepare a command or reference a file.",
  draft: "Resolve the current command, attachments or comments first.",
} as const

export type SkillDeckKey = keyof typeof en

const zh: Record<SkillDeckKey, string> = {
  title: "快捷操作",
  command: "命令",
  skill: "技能",
  file: "项目文件",
  retry: "重试加载命令",
  args: "作为参数",
  preview: "把草稿作为命令参数，发送前可以撤销。",
  search: "搜索命令和技能…",
  all: "全部",
  recent: "最近选择",
  favorites: "收藏",
  loaded: "本会话已装载",
  empty: "没有匹配的操作。",
  insert: "插入",
  favorite: "收藏",
  favorited: "已收藏",
  close: "关闭快捷操作",
  hint: "插入命令或引用项目文件，检查后再发送。",
  draft: "请先处理已有命令、附件或评论。",
}

const dictionaries: Record<GuiV2Locale, Record<SkillDeckKey, string>> = { en, zh }

export function skillDeckT(key: SkillDeckKey, params?: Record<string, string | number>) {
  const template = dictionaries[guiV2Locale][key]
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`))
}
