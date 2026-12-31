import { createSignal } from "solid-js"
import { selectionFromLines } from "@/context/file/types"
import { isReviewSource, type ReviewRevision } from "@/utils/comment-note"
import { readDraftValue, readPersistedDraftValue, windowDrafts, writeDraftValue } from "./draft-storage"

export type ReviewSource = "file" | ReviewRevision["source"]
export type ReviewComment = {
  id: string
  path: string
  source: ReviewSource
  side: ReviewRevision["side"]
  start: number
  end: number
  patchRow?: number
  preview: string
  comment: string
}

export type ReviewAnchor = Pick<ReviewComment, "path" | "source" | "side" | "start" | "end" | "preview" | "patchRow">

export const PREVIEW_LIMIT = 4096

export function readReviewComments(value: unknown): ReviewComment[] {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value)
    } catch {
      return []
    }
  }
  if (!Array.isArray(value)) return []
  return value.filter(
    (c): c is ReviewComment =>
      c &&
      typeof c.id === "string" &&
      c.id.length > 0 &&
      typeof c.path === "string" &&
      c.path.length > 0 &&
      (c.source === "file" || isReviewSource(c.source)) &&
      (c.side === "deletions" || c.side === "additions") &&
      Number.isSafeInteger(c.start) &&
      c.start > 0 &&
      Number.isSafeInteger(c.end) &&
      c.end >= c.start &&
      (c.patchRow === undefined || (c.source === "latest" && Number.isSafeInteger(c.patchRow) && c.patchRow >= 0)) &&
      typeof c.comment === "string" &&
      !!c.comment.trim() &&
      typeof c.preview === "string" &&
      c.preview.length <= PREVIEW_LIMIT,
  )
}

export type PendingComment = Omit<ReviewAnchor, "preview"> & {
  version: string
  anchor: number
  last: number
  text: string
}

const inlineDrafts = windowDrafts<PendingComment[]>()

export function createReviewDraft(key: string, search: (query: string, signal: AbortSignal) => Promise<string[]>, client?: object) {
  const pending = client && inlineDrafts(client, key)
  const [edits, setEdits] = createSignal<PendingComment[]>(pending?.read() ?? [])
  const [items, setItems] = createSignal(readReviewComments(readDraftValue(key)))
  const encode = (notes: ReviewComment[]) => (notes.length ? JSON.stringify(notes) : "")
  function replace(notes: ReviewComment[]) {
    setItems(notes)
    writeDraftValue(key, encode(notes), true)
  }
  return {
    items,
    search,
    edits,
    updateEdit(previous: PendingComment | undefined, next?: PendingComment) {
      const list = setEdits((all) => {
        const others = all.filter((entry) => entry !== previous)
        return next ? [...others, next] : others
      })
      pending?.write(list.length ? list : undefined)
    },
    replace,
    saved: () => !items().length || readPersistedDraftValue(key) === encode(items()),
    put(note: ReviewComment) {
      const list = items()
      replace(
        list.some((item) => item.id === note.id)
          ? list.map((item) => (item.id === note.id ? note : item))
          : [...list, note],
      )
    },
    remove(id: string) {
      replace(items().filter((item) => item.id !== id))
    },
  }
}

export type ReviewDraft = ReturnType<typeof createReviewDraft>

export function commentContext(note: ReviewComment) {
  return {
    key: note.id,
    type: "file" as const,
    partID: note.id,
    path: note.path,
    selection: selectionFromLines(note),
    comment: note.comment,
    preview: note.preview,
    commentOrigin: note.source === "file" ? ("file" as const) : ("review" as const),
    revision: note.source === "file" ? undefined : { source: note.source, side: note.side },
  }
}
