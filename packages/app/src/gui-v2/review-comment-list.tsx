import { createSignal, For, lazy, onCleanup, Show, Suspense } from "solid-js"
import { resolveTemplate, translator } from "@solid-primitives/i18n"
import { dict as en } from "@redcode-ai/ui/i18n/en"
import { I18nProvider } from "@redcode-ai/ui/context/i18n"
import type { LineCommentEditorProps } from "@redcode-ai/ui/line-comment"
import { guiV2Locale } from "./strings"
import { projectT } from "./project-panel.strings"
import type { ReviewComment, ReviewDraft } from "./review-comments"

export function reviewLocation(note: Pick<ReviewComment, "path" | "source" | "side" | "start" | "end">) {
  const range = note.start === note.end ? note.start : `${note.start}–${note.end}`
  const location = `${note.path}:${range}`
  if (note.source === "file") return location
  const revision = projectT(`changes.${note.source}`)
  return `${location} · ${revision} · ${projectT(note.side === "deletions" ? "review.before" : "review.after")}`
}

// I18nProvider already includes English. Load the editor and any translation on demand.
const LineEditor = lazy(async () => {
  const [{ LineCommentEditor }, { dict }] = await Promise.all([
    import("@redcode-ai/ui/line-comment"),
    guiV2Locale === "zh" ? import("@redcode-ai/ui/i18n/zh") : { dict: en },
  ])
  const messages: Record<string, string> = dict
  const i18n = { locale: () => guiV2Locale, t: translator(() => messages, resolveTemplate) }
  return {
    default: (props: LineCommentEditorProps) => (
      <I18nProvider value={i18n}>
        <LineCommentEditor {...props} />
      </I18nProvider>
    ),
  }
})

export function ReviewCommentEditor(props: {
  label: string
  value: string
  onInput: (value: string) => void
  quote?: { label: string; insert: () => void }
  onSave: () => void
  onCancel: () => void
  search?: ReviewDraft["search"]
}) {
  let pending: AbortController | undefined
  onCleanup(() => pending?.abort())
  async function paths(query: string) {
    pending?.abort()
    pending = new AbortController()
    return props.search?.(query, pending.signal).catch(() => []) ?? []
  }
  return (
    <div class="gui-v2-review-editor" role="group" aria-label={props.label}>
      <Suspense>
        <LineEditor
          inline
          rows={2}
          value={props.value}
          selection={props.label}
          onInput={props.onInput}
          onSubmit={props.onSave}
          onCancel={props.onCancel}
          cancelLabel={projectT("review.cancel")}
          submitLabel={projectT("review.save")}
          mention={{ items: paths }}
        />
      </Suspense>
      <Show when={props.quote}>
        {(quote) => <button type="button" class="gui-v2-button" onClick={() => quote().insert()}>{quote().label}</button>}
      </Show>
    </div>
  )
}

export function ReviewCommentList(props: {
  notes: ReviewComment[]
  onLocate?: (note: ReviewComment) => void
  review?: ReviewDraft
}) {
  const [editing, setEditing] = createSignal<{ id: string; value: string }>()
  return (
    <Show when={props.notes.length}>
      <ul class="gui-v2-review-list" data-slot="review-comments" aria-label={projectT("review.label")}>
        <For each={props.notes}>
          {(note) => (
            <li>
              <Show
                when={editing()?.id === note.id}
                fallback={
                  <>
                    <Show when={props.onLocate} fallback={<strong>{reviewLocation(note)}</strong>}>
                      {(locate) => (
                        <button type="button" class="gui-v2-review-location" onClick={() => locate()(note)}>
                          {reviewLocation(note)}
                        </button>
                      )}
                    </Show>
                    <span class="gui-v2-review-body">{note.comment}</span>
                    <Show when={props.review}>
                      <button
                        type="button"
                        class="gui-v2-button"
                        onClick={() => setEditing({ id: note.id, value: note.comment })}
                      >
                        {projectT("review.edit")}
                      </button>
                    </Show>
                    <Show when={props.review}>
                      {(draft) => (
                        <button type="button" class="gui-v2-button" onClick={() => draft().remove(note.id)}>
                          {projectT("review.remove")}
                        </button>
                      )}
                    </Show>
                  </>
                }
              >
                <ReviewCommentEditor
                  search={props.review?.search}
                  label={reviewLocation(note)}
                  value={editing()!.value}
                  onInput={(value) => setEditing({ id: note.id, value })}
                  onSave={() => {
                    props.review?.put({ ...note, comment: editing()!.value.trim() })
                    setEditing(undefined)
                  }}
                  onCancel={() => setEditing(undefined)}
                />
              </Show>
            </li>
          )}
        </For>
      </ul>
    </Show>
  )
}
