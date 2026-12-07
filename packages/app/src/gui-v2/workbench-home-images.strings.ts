/*
 * 首页「最近图片」条的独立文案，语言取自 strings.ts 的 guiV2Locale。
 */
import type { GuiV2Locale } from "./strings"
import { guiV2Locale } from "./strings"

const en = {
  title: "Recent images",
  open: "Show recent images",
  close: "Hide recent images",
  empty: "No images yet.",
  loading: "Loading…",
  loadError: "Could not read recent images.",
  imageError: "Could not load this image.",
  retry: "Retry",
} as const

export type WorkbenchHomeImagesKey = keyof typeof en

const zh: Record<WorkbenchHomeImagesKey, string> = {
  title: "最近图片",
  open: "展开最近图片",
  close: "收起最近图片",
  empty: "还没有图片",
  loading: "加载中…",
  loadError: "最近图片读取失败。",
  imageError: "这张图片读取失败。",
  retry: "重试",
}

const ja: Record<WorkbenchHomeImagesKey, string> = {
  title: "最近の画像",
  open: "最近の画像を表示",
  close: "最近の画像を隠す",
  empty: "画像はまだありません",
  loading: "読み込み中…",
  loadError: "最近の画像を読み込めませんでした。",
  imageError: "この画像を読み込めませんでした。",
  retry: "再試行",
}

const dictionaries: Record<GuiV2Locale, Record<WorkbenchHomeImagesKey, string>> = { en, zh, ja }

export function workbenchHomeImagesT(key: WorkbenchHomeImagesKey) {
  return dictionaries[guiV2Locale][key]
}
