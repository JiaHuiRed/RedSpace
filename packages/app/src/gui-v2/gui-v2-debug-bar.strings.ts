/*
 * GuiV2DebugBar 的独立文案：V2 外壳按需加载，不与 V1 的整份字典或全局 strings 混用。
 * 语言取自 strings.ts 导出的 guiV2Locale。
 */
import type { GuiV2Locale } from "./strings"
import { guiV2Locale } from "./strings"

const en = {
  ariaLabel: "Development performance diagnostics",
  na: "n/a",
  "nav.label": "NAV",
  "nav.tip": "Current V2 area derived from the hash route.",
  "fps.label": "FPS",
  "fps.tip": "Rolling frames per second over the last 5 seconds.",
  "frame.label": "FRAME",
  "frame.tip": "Worst frame time over the last 5 seconds.",
  "jank.label": "JANK",
  "jank.tip": "Frames over 32ms in the last 5 seconds.",
  "long.label": "LONG",
  "long.tip": "Blocked time and long-task count in the last 5 seconds. Max task: {max}.",
  "delay.label": "DELAY",
  "delay.tip": "Worst observed input delay in the last 5 seconds.",
  "inp.label": "INP",
  "inp.tip":
    "Approximate interaction duration over the last 5 seconds. Similar to INP, not the official Web Vitals INP.",
  "cls.label": "CLS",
  "cls.tip": "Cumulative layout shift for the current app lifetime.",
  "mem.label": "MEM",
  "mem.tipUnavailable": "Used JS heap vs heap limit. Chromium only.",
  "mem.tip": "Used JS heap vs heap limit. {used} of {limit}.",
  "area.home": "Home",
  "area.project": "Project",
  "area.session": "Session",
  "area.chat": "Chat",
  "area.settings": "Settings",
} as const

export type DebugBarKey = keyof typeof en

const zh: Record<DebugBarKey, string> = {
  ariaLabel: "开发性能诊断",
  na: "不适用",
  "nav.label": "NAV",
  "nav.tip": "按 hash 路由显示的当前 V2 区域。",
  "fps.label": "FPS",
  "fps.tip": "过去 5 秒内的滚动帧率。",
  "frame.label": "FRAME",
  "frame.tip": "过去 5 秒内最差的帧时间。",
  "jank.label": "JANK",
  "jank.tip": "过去 5 秒内超过 32ms 的帧。",
  "long.label": "LONG",
  "long.tip": "过去 5 秒内的阻塞时间和长任务计数。最大任务：{max}。",
  "delay.label": "DELAY",
  "delay.tip": "过去 5 秒内观察到的最差输入延迟。",
  "inp.label": "INP",
  "inp.tip": "过去 5 秒内的近似交互持续时间。接近 INP，但不是官方 Web Vitals INP。",
  "cls.label": "CLS",
  "cls.tip": "当前应用生命周期的累积布局偏移。",
  "mem.label": "MEM",
  "mem.tipUnavailable": "使用的 JS 堆与堆限制。仅限 Chromium。",
  "mem.tip": "使用的 JS 堆与堆限制。{used} / {limit}。",
  "area.home": "首页",
  "area.project": "项目",
  "area.session": "会话",
  "area.chat": "聊天",
  "area.settings": "设置",
}

const ja: Record<DebugBarKey, string> = {
  ariaLabel: "開発パフォーマンス診断",
  na: "n/a",
  "nav.label": "NAV",
  "nav.tip": "ハッシュルートから判定した現在の V2 エリア。",
  "fps.label": "FPS",
  "fps.tip": "過去5秒間のローリングフレーム/秒。",
  "frame.label": "FRAME",
  "frame.tip": "過去5秒間の最悪フレーム時間。",
  "jank.label": "JANK",
  "jank.tip": "過去5秒間で32msを超えたフレーム。",
  "long.label": "LONG",
  "long.tip": "過去5秒間のブロック時間と長時間タスク数。最大タスク: {max}。",
  "delay.label": "DELAY",
  "delay.tip": "過去5秒間で観測された最悪の入力遅延。",
  "inp.label": "INP",
  "inp.tip": "過去5秒間の近似インタラクション時間。INP に近い値で、公式の Web Vitals INP ではありません。",
  "cls.label": "CLS",
  "cls.tip": "現在のアプリ寿命における累積レイアウトシフト。",
  "mem.label": "MEM",
  "mem.tipUnavailable": "使用中の JS ヒープとヒープ制限。Chromium のみ。",
  "mem.tip": "使用中の JS ヒープとヒープ制限。{used} / {limit}。",
  "area.home": "ホーム",
  "area.project": "プロジェクト",
  "area.session": "セッション",
  "area.chat": "チャット",
  "area.settings": "設定",
}

const dictionaries: Record<GuiV2Locale, Record<DebugBarKey, string>> = { en, zh, ja }

export function debugBarT(key: DebugBarKey, params?: Record<string, string | number>) {
  const template = dictionaries[guiV2Locale][key]
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`))
}
