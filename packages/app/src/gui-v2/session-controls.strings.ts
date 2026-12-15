/*
 * SessionControls 的独立文案：V2 外壳按需加载，不与 V1 的整份字典或全局 strings 混用。
 * 语言取自 strings.ts 导出的 guiV2Locale。
 */
import type { GuiV2Locale } from "./strings"
import { guiV2Locale } from "./strings"

const en = {
  "permission.title": "Permission required",
  "permission.requested": "Requested",
  "permission.alwaysScope": "Always allow covers",
  "permission.diffShow": "View proposed changes",
  "permission.diffHide": "Hide proposed changes",
  "permission.diffLimit": "Showing the first {lines} lines.",
  "permission.once": "Allow once",
  "permission.always": "Always allow",
  "permission.reject": "Deny",
  "permission.error": "Couldn't send your decision. Try again.",
  "question.title": "Question from the assistant",
  "question.progress": "Question {current} of {total}",
  "question.multiple": "Select all that apply.",
  "question.custom": "Your answer",
  "question.customPlaceholder": "Type your own answer",
  "question.reply": "Send answer",
  "question.reject": "Dismiss",
  "question.next": "Next question",
  "question.submitAll": "Send all answers",
  "question.skip": "Skip this question",
  "question.unskip": "Answer this question",
  "question.answered": "Answered",
  "question.unanswered": "Not answered",
  "question.skipped": "Skipped",
  "question.pending": "Unanswered: {count}. Answer or skip explicitly before sending.",
  "question.skipHint": "This question will be sent as an empty answer.",
  "question.error": "Couldn't send your answer. Try again.",
  "stop.running": "Running",
  "stop.retrying": "Retrying",
  "stop.stop": "Stop",
  "stop.stopping": "Stopping…",
  "stop.error": "Couldn't stop this turn. Try again.",
  "stop.unconfirmed": "Stop requested. The server is still running this turn.",
  "refresh.error": "Couldn't refresh pending requests.",
  "refresh.retry": "Retry",
  "subagent": "Subagent",
} as const

export type SessionControlsKey = keyof typeof en

const zh: Record<SessionControlsKey, string> = {
  "permission.title": "需要授权",
  "permission.requested": "请求内容",
  "permission.alwaysScope": "始终允许覆盖",
  "permission.diffShow": "查看拟改内容",
  "permission.diffHide": "收起拟改内容",
  "permission.diffLimit": "仅显示前 {lines} 行。",
  "permission.once": "允许一次",
  "permission.always": "始终允许",
  "permission.reject": "拒绝",
  "permission.error": "授权决定未能送达，请重试。",
  "question.title": "助手提问",
  "question.progress": "第 {current} / {total} 个问题",
  "question.multiple": "可多选。",
  "question.custom": "自定义回答",
  "question.customPlaceholder": "输入自定义回答",
  "question.reply": "提交回答",
  "question.reject": "拒绝回答",
  "question.next": "下一题",
  "question.submitAll": "提交全部回答",
  "question.skip": "跳过此题",
  "question.unskip": "取消跳过",
  "question.answered": "已答",
  "question.unanswered": "未答",
  "question.skipped": "已跳过",
  "question.pending": "还有 {count} 个问题未回答，请作答或明确跳过。",
  "question.skipHint": "此题已跳过，提交时会发送空回答。",
  "question.error": "回答未能送达，请重试。",
  "stop.running": "正在运行",
  "stop.retrying": "正在重试",
  "stop.stop": "停止",
  "stop.stopping": "正在停止…",
  "stop.error": "停止请求失败，请重试。",
  "stop.unconfirmed": "已发送停止请求，但服务端仍在运行本轮。",
  "refresh.error": "无法刷新待处理的请求。",
  "refresh.retry": "重试",
  subagent: "子代理",
}

const dictionaries: Record<GuiV2Locale, Record<SessionControlsKey, string>> = { en, zh }

export function sessionControlsT(key: SessionControlsKey, params?: Record<string, string | number>) {
  const template = dictionaries[guiV2Locale][key]
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`))
}
