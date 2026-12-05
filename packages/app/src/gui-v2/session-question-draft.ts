import type { QuestionInfo } from "@redcode-ai/sdk/v2/client"
import { pathKey } from "@/utils/path-key"

// F05 的待答草稿：只在当前窗口内保存选择、自定义文字、当前题与显式跳过。
// - 按键为 serverKey + directory + 请求所属会话 + requestID，离开视图再回来仍能恢复；
// - 模块内 Map 有固定上限，重写同一请求只刷新位置，超出按写入顺序淘汰；
// - 权威待答列表返回时清掉目录内已不在列表里的请求（离页期间完成、拒绝或失效）；
// - 完成或拒绝单个请求时只删除它的记录，发送失败保留。

const DRAFT_LIMIT = 40

export type QuestionDraftScope = {
  serverKey: string
  directory: string
  sessionID: string
  requestID: string
}

export type QuestionDraft = {
  fingerprint: string
  tab: number
  answers: string[][]
  custom: string[]
  skipped: boolean[]
}

type StoredQuestionDraft = QuestionDraftScope & { directoryKey: string; draft: QuestionDraft }

const drafts = new Map<string, StoredQuestionDraft>()

export function questionFingerprint(questions: readonly QuestionInfo[]): string {
  // 题目正文、选项标签与描述、多选/自定义开关都会影响旧答案是否仍成立，整体参与指纹。
  return JSON.stringify(questions)
}

export function questionDraftKey(scope: QuestionDraftScope) {
  return `${scope.serverKey}\u0000${pathKey(scope.directory)}\u0000${scope.sessionID}\u0000${scope.requestID}`
}

export function readQuestionDraft(scope: QuestionDraftScope, fingerprint: string): QuestionDraft | undefined {
  const key = questionDraftKey(scope)
  const stored = drafts.get(key)
  if (!stored) return
  // Map 只由本模块写入；指纹不同即题目已变化（含题目数量），旧草稿只清理这一条。
  if (stored.draft.fingerprint !== fingerprint) {
    drafts.delete(key)
    return
  }
  return stored.draft
}

export function isBlankQuestionDraft(draft: QuestionDraft): boolean {
  return (
    draft.tab === 0 &&
    draft.answers.every((item) => item.length === 0) &&
    draft.custom.every((item) => item.trim().length === 0) &&
    draft.skipped.every((item) => !item)
  )
}

export function writeQuestionDraft(scope: QuestionDraftScope, draft: QuestionDraft) {
  const key = questionDraftKey(scope)
  // 同一请求重写时移到最新位置，避免去重后反而被当成最旧淘汰。
  drafts.delete(key)
  drafts.set(key, { ...scope, directoryKey: pathKey(scope.directory), draft })
  while (drafts.size > DRAFT_LIMIT) {
    const oldest = drafts.keys().next().value
    if (oldest === undefined) return
    drafts.delete(oldest)
  }
}

export function discardQuestionDraft(scope: QuestionDraftScope) {
  drafts.delete(questionDraftKey(scope))
}

/** 权威列表只返回目录内仍待处理的请求；不在列表里的草稿按其 requestID 局部清理。
 *  keep 是快照开始后才到达的请求，旧快照不包含它们，不能顺手清掉。 */
export function pruneQuestionDrafts(
  serverKey: string,
  directory: string,
  pending: ReadonlySet<string>,
  keep: ReadonlySet<string> = new Set(),
) {
  const directoryKey = pathKey(directory)
  for (const [key, stored] of drafts) {
    if (stored.serverKey !== serverKey || stored.directoryKey !== directoryKey) continue
    if (pending.has(stored.requestID) || keep.has(stored.requestID)) continue
    drafts.delete(key)
  }
}
