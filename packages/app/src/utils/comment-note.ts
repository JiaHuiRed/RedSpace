import type { Part } from "@redcode-ai/sdk/v2/client"
import type { FileSelection } from "@/context/file/types"

export type ReviewRevision = { source: "worktree" | "session" | "branch" | "latest"; side: "additions" | "deletions" }

export function isReviewSource(source: unknown): source is ReviewRevision["source"] {
  return source === "worktree" || source === "session" || source === "branch" || source === "latest"
}

export type PromptComment = {
  revision?: ReviewRevision
  path: string
  selection?: FileSelection
  comment: string
  preview?: string
  origin?: "review" | "file"
}

function selection(selection: unknown) {
  if (!selection || typeof selection !== "object") return undefined
  const startLine = Number((selection as FileSelection).startLine)
  const startChar = Number((selection as FileSelection).startChar)
  const endLine = Number((selection as FileSelection).endLine)
  const endChar = Number((selection as FileSelection).endChar)
  if (![startLine, startChar, endLine, endChar].every(Number.isFinite)) return undefined
  return {
    startLine,
    startChar,
    endLine,
    endChar,
  } satisfies FileSelection
}

export function createCommentMetadata(input: PromptComment) {
  return {
    RedCodeComment: {
      path: input.path,
      selection: input.selection,
      comment: input.comment,
      preview: input.preview,
      origin: input.origin,
      ...(input.revision && { revision: input.revision }),
    },
  }
}

export function readCommentMetadata(value: unknown) {
  if (!value || typeof value !== "object") return
  const meta = (value as { RedCodeComment?: unknown }).RedCodeComment
  if (!meta || typeof meta !== "object") return
  const path = (meta as { path?: unknown }).path
  const comment = (meta as { comment?: unknown }).comment
  if (typeof path !== "string" || typeof comment !== "string") return
  const preview = (meta as { preview?: unknown }).preview
  const origin = (meta as { origin?: unknown }).origin
  const revision = (meta as { revision?: Partial<ReviewRevision> }).revision
  return {
    ...(revision &&
      isReviewSource(revision.source) &&
      (revision.side === "additions" || revision.side === "deletions") && {
        revision: { source: revision.source, side: revision.side },
      }),
    path,
    selection: selection((meta as { selection?: unknown }).selection),
    comment,
    preview: typeof preview === "string" ? preview : undefined,
    origin: origin === "review" || origin === "file" ? origin : undefined,
  } satisfies PromptComment
}

export function formatCommentNote(input: PromptComment) {
  const start = input.selection ? Math.min(input.selection.startLine, input.selection.endLine) : undefined
  const end = input.selection ? Math.max(input.selection.startLine, input.selection.endLine) : undefined
  const range =
    start === undefined || end === undefined
      ? "this file"
      : start === end
        ? `line ${start}`
        : `lines ${start} through ${end}`
  const note = `The user made the following comment regarding ${range} of ${input.path}: ${input.comment}`
  if (!input.revision) return note
  const source = {
    session: "Session snapshot",
    latest: "Latest turn with file edits in this session",
    branch: "Diff against the default branch",
    worktree: "Working tree diff",
  }[input.revision.source]
  const side = input.revision.side === "deletions" ? "before" : "after"
  return `${note}\n[${source}, ${side} the change]\n${input.preview ?? ""}`
}

export function parseCommentNote(text: string): PromptComment | undefined {
  const match = text.match(
    /^The user made the following comment regarding (this file|line (\d+)|lines (\d+) through (\d+)) of (.+?): ([\s\S]+)$/,
  )
  if (!match) return
  const start = match[2] ? Number(match[2]) : match[3] ? Number(match[3]) : undefined
  const end = match[2] ? Number(match[2]) : match[4] ? Number(match[4]) : undefined
  return {
    path: match[5],
    selection:
      start !== undefined && end !== undefined
        ? {
            startLine: start,
            startChar: 0,
            endLine: end,
            endChar: 0,
          }
        : undefined,
    comment: match[6],
  } satisfies PromptComment
}

export function readCommentPart(part: Part): PromptComment | undefined {
  if (part.type === "text" && part.synthetic) return readCommentMetadata(part.metadata) ?? parseCommentNote(part.text)
}
