/*
 * CompanionMenu 的独立文案：V2 外壳按需加载，不与 V1 的整份字典或全局 strings 混用。
 * 语言取自 strings.ts 导出的 guiV2Locale。
 */
import type { GuiV2Locale } from "./strings"
import { guiV2Locale } from "./strings"

const en = {
  "load.failed": "Couldn't load this companion.",
  "avatar.remove": "Remove avatar",
  "avatar.remove.failed": "Couldn't remove the avatar.",
  "user.title": "About you",
  "user.notes": "Preferences and background",
  "user.save": "Save notes",
  "user.failed": "Couldn't save these notes.",
  "user.conflict": "This profile changed after the menu opened. Close and reopen this menu to load the latest version.",
  "user.tooLarge": "Your personal profile must fit within 16 KiB. Shorten it before saving.",
  "introduction.pause": "Talk about something else",
  "introduction.complete": "Leave it here",
  "introduction.failed": "Couldn't update the introduction state. Try again.",
} as const

export type CompanionActionsKey = keyof typeof en

const zh: Record<CompanionActionsKey, string> = {
  "load.failed": "没能读取这位伙伴。",
  "avatar.remove": "移除头像",
  "avatar.remove.failed": "没能移除头像。",
  "user.title": "关于你",
  "user.notes": "偏好与背景",
  "user.save": "保存备注",
  "user.failed": "没能保存备注。",
  "user.conflict": "菜单打开后这份资料已被改动。关闭并重新打开菜单，读取最新内容后再保存。",
  "user.tooLarge": "个人资料不能超过 16 KiB，请缩短后再保存。",
  "introduction.pause": "先聊别的",
  "introduction.complete": "就这样",
  "introduction.failed": "没能更新引导状态，请重试。",
}

const ja: Record<CompanionActionsKey, string> = {
  "load.failed": "このパートナーを読み込めませんでした。",
  "avatar.remove": "アイコンを削除",
  "avatar.remove.failed": "アイコンを削除できませんでした。",
  "user.title": "あなたについて",
  "user.notes": "好みと背景",
  "user.save": "メモを保存",
  "user.failed": "メモを保存できませんでした。",
  "user.conflict":
    "メニューを開いた後にプロフィールが変更されました。メニューを閉じて開き直し、最新の内容を読み込んでから保存してください。",
  "user.tooLarge": "個人プロフィールは 16 KiB 以内にしてください。",
  "introduction.pause": "別の話をする",
  "introduction.complete": "ひとまずここまで",
  "introduction.failed": "はじめかたの状態を更新できませんでした。もう一度お試しください。",
}

const dictionaries: Record<GuiV2Locale, Record<CompanionActionsKey, string>> = { en, zh, ja }

export function companionActionsT(key: CompanionActionsKey) {
  return dictionaries[guiV2Locale][key]
}
