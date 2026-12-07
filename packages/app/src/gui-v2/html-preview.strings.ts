// GUI V2 HTML 预览的本地文案：跟随入口语言，不改 V1 字典。
import { guiV2Locale } from "./strings"

const en = {
  "pane.title": "HTML preview",
  "pane.close": "Close preview",
  "pane.openLocal": "Open local file",
  "pane.reload": "Reload",
  "pane.retry": "Retry",
  "pane.recent": "Recent HTML",
  "pane.newTab": "New tab",
  "pane.address": "File path",
  "pane.empty.project": "Project HTML files can also be previewed from the file tree.",
  "pane.empty.localOnly": "Supports single-file .html and .htm pages.",
  "pane.loading": "Loading HTML…",
  "pane.isolation": "Runs in an isolated frame: external resources and sibling files are blocked.",
  "pane.notice.truncated": "The preview shows the first part of this file; it was truncated on read.",
  "pane.notice.empty": "This HTML file is empty.",
  "pane.error.invalidPath": "Only HTML files inside this project can be previewed.",
  "pane.error.noProject": "Select a project to preview its files. Local files still work.",
  "pane.error.type": "Choose an .html or .htm file.",
  "pane.error.size": "This file is larger than 5 MiB.",
  "pane.error.read": "Couldn't read this HTML file.",
  "pane.error.binary": "This file is not text HTML, so it can't be previewed.",
  "pane.error.encoded": "This file is encoded, so it can't be previewed as HTML.",
} as const

export type HtmlPreviewKey = keyof typeof en

const zh: Record<HtmlPreviewKey, string> = {
  "pane.title": "HTML 预览",
  "pane.close": "关闭预览",
  "pane.openLocal": "打开本地文件",
  "pane.reload": "重新载入",
  "pane.retry": "重试",
  "pane.recent": "最近 HTML",
  "pane.newTab": "新标签页",
  "pane.address": "文件路径",
  "pane.empty.project": "也可以从项目文件树中预览 HTML 文件。",
  "pane.empty.localOnly": "支持 .html 和 .htm 单文件网页。",
  "pane.loading": "正在加载 HTML…",
  "pane.isolation": "在隔离框架中运行：不加载外部资源和同目录文件。",
  "pane.notice.truncated": "预览只显示这个文件的前一部分；读取时被截断。",
  "pane.notice.empty": "这个 HTML 文件是空的。",
  "pane.error.invalidPath": "只能预览此项目内的 HTML 文件。",
  "pane.error.noProject": "选择项目后才能预览项目文件；本地文件仍然可用。",
  "pane.error.type": "请选择 .html 或 .htm 文件。",
  "pane.error.size": "这个文件超过 5 MiB。",
  "pane.error.read": "无法读取这个 HTML 文件。",
  "pane.error.binary": "这不是文本 HTML，无法预览。",
  "pane.error.encoded": "这个文件是编码内容，无法作为 HTML 预览。",
}

const ja: Record<HtmlPreviewKey, string> = {
  "pane.title": "HTML プレビュー",
  "pane.close": "プレビューを閉じる",
  "pane.openLocal": "ローカルファイルを開く",
  "pane.reload": "再読み込み",
  "pane.retry": "再試行",
  "pane.recent": "最近の HTML",
  "pane.newTab": "新しいタブ",
  "pane.address": "ファイルパス",
  "pane.empty.project": "プロジェクトの HTML はファイルツリーからもプレビューできます。",
  "pane.empty.localOnly": "単一ファイルの .html と .htm に対応しています。",
  "pane.loading": "HTML を読み込み中…",
  "pane.isolation": "隔離されたフレームで実行します。外部リソースと同階層のファイルは読み込みません。",
  "pane.notice.truncated": "このファイルの先頭部分のみ表示しています（読み込み時に切り詰められました）。",
  "pane.notice.empty": "この HTML ファイルは空です。",
  "pane.error.invalidPath": "このプロジェクト内の HTML ファイルだけをプレビューできます。",
  "pane.error.noProject": "プロジェクトを選ぶとそのファイルをプレビューできます。ローカルファイルは利用できます。",
  "pane.error.type": ".html または .htm ファイルを選択してください。",
  "pane.error.size": "このファイルは 5 MiB を超えています。",
  "pane.error.read": "この HTML ファイルを読み込めませんでした。",
  "pane.error.binary": "テキスト HTML ではないためプレビューできません。",
  "pane.error.encoded": "エンコードされたファイルのため HTML としてプレビューできません。",
}

const dictionaries: Record<"en" | "zh" | "ja", Record<HtmlPreviewKey, string>> = { en, zh, ja }

export function htmlPreviewT(key: HtmlPreviewKey) {
  return dictionaries[guiV2Locale][key]
}
