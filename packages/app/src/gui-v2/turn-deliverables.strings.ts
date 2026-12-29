/*
 * 轮次工件卡片的独立文案；语言取自 strings.ts 导出的 guiV2Locale。
 */
import { createTranslator } from "./strings"

const en = {
  title: "Made this turn",
  subtitle: "Files written this turn, ready to open.",
  open: "Open",
  copyPath: "Copy path",
  copied: "Path copied",
  failed: "Could not open the file",
  view: "View",
  source: "View source step",
  currentVersion: "Opens the current workspace version.",
  less: "Show less",
  more: "Show {count} more",
  "change.created": "Created",
  "change.updated": "Updated",
  "change.moved": "Moved",
  "change.linked": "Reply link",
  "kind.document": "Document",
  "kind.page": "Web page",
  "kind.image": "Image",
  "kind.audio": "Audio",
  "kind.file": "File",
} as const

export type TurnDeliverablesKey = keyof typeof en

const zh: Record<TurnDeliverablesKey, string> = {
  title: "本轮产出",
  subtitle: "本轮写入的文件，点开即是当前版本。",
  open: "打开",
  copyPath: "复制路径",
  copied: "路径已复制",
  failed: "打开失败",
  view: "查看",
  source: "查看来源",
  currentVersion: "打开的是当前工作区版本。",
  less: "收起",
  more: "再看 {count} 个",
  "change.created": "已创建",
  "change.updated": "已更新",
  "change.moved": "已移动",
  "change.linked": "回复链接",
  "kind.document": "文档",
  "kind.page": "网页",
  "kind.image": "图片",
  "kind.audio": "音频",
  "kind.file": "文件",
}

export const turnDeliverablesT = createTranslator({ en, zh })
