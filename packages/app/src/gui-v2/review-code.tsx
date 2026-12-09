import { copyText } from "@redcode-ai/ui/clipboard"
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import { Identifier } from "@/utils/id"
import { projectT, projectWindow } from "./project-panel.strings"
import { ReviewCommentEditor, ReviewCommentList, reviewLocation } from "./review-comment-list"
import type { ReviewComment, ReviewDraft, ReviewSource } from "./review-comments"
import { indexReviewLines, PAGE_LINES, type CodeLine, type ReviewSide } from "./review-lines"
import { createSyntax, SyntaxText, type SyntaxGroup } from "./syntax-code"

export type ReadingPosition = { top: number; page: number }
type Range = { anchor: CodeLine; last: CodeLine; side: ReviewSide }

export function ReviewCode(props: {
  content: string
  path: string
  source: ReviewSource
  position: ReadingPosition
  line?: number
  review?: ReviewDraft
  focus?: ReviewComment
}) {
  const diff = () => props.source !== "file"
  const shape = createMemo(() => indexReviewLines(props.content, diff()))
  const [requestedPage, setPage] = createSignal(props.position.page)
  const page = () => Math.min(requestedPage(), shape().pages - 1)
  const rows = createMemo(() => shape().rows(page()))
  const syntax = createSyntax(() => {
    const path = props.path
    const current = rows()
    if (!diff()) {
      const context = page() > 0 ? shape().rows(page() - 1).slice(-40).map((row) => row.text) : undefined
      return { groups: [{ rows: current, context }], target: { path } }
    }
    const groups = new Map<string, SyntaxGroup>()
    for (const row of current) {
      if (row.kind !== "add" && row.kind !== "del" && row.kind !== "context") continue
      for (const side of ["additions", "deletions"] as const) {
        if (row[side] === undefined) continue
        const key = `${row.hunk}:${side}`
        let group = groups.get(key)
        if (!group) groups.set(key, (group = { rows: [] }))
        // Color context rows from the new side; carry them through the old-side grammar too.
        group.rows.push({ index: row.kind === "context" && side === "deletions" ? -1 : row.index, text: row.text.slice(1) })
      }
    }
    return { groups: [...groups.values()], target: { path } }
  })
  const [selection, setSelection] = createSignal<Range>()
  const [body, setBody] = createSignal("")
  const [missing, setMissing] = createSignal(false)
  const [copyState, setCopyState] = createSignal<"idle" | "copied" | "error">("idle")
  let surface: HTMLDivElement | undefined
  let copyTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(copyTimer))

  const annotations = createMemo(() => {
    const map = new Map<string, ReviewComment[]>()
    for (const note of props.review?.items() ?? []) {
      if (note.path !== props.path || note.source !== props.source) continue
      if (shape().locate(note) < 0) continue
      const key = `${note.side}:${note.start}`
      if (!map.has(key)) map.set(key, [])
      map.get(key)!.push(note)
    }
    return map
  })

  function goToPage(target: number) {
    const next = Math.min(Math.max(target, 0), shape().pages - 1)
    if (next === page()) return
    props.position.page = next
    props.position.top = 0
    setPage(next)
    if (surface) surface.scrollTop = 0
  }

  function pick(row: CodeLine, side: ReviewSide, extend: boolean) {
    const previous = selection()
    const keep = extend && previous?.side === side && previous.anchor.hunk === row.hunk
    if (!keep) setBody("")
    setMissing(false)
    setSelection({ anchor: keep ? previous.anchor : row, last: row, side })
  }

  const location = createMemo(() => {
    const range = selection()
    if (!range) return
    const a = range.anchor[range.side]!
    const b = range.last[range.side]!
    return { path: props.path, source: props.source, side: range.side, start: Math.min(a, b), end: Math.max(a, b) }
  })

  function finish(save: boolean) {
    const range = selection()
    const place = location()
    if (!range || !place) return
    if (save && body().trim())
      props.review?.put({
        ...place,
        id: Identifier.ascending("part"),
        comment: body().trim(),
        preview: shape().preview(range.anchor, range.last, range.side),
      })
    setSelection(undefined)
    setBody("")
    surface
      ?.querySelector<HTMLButtonElement>(`[data-side="${range.side}"][data-line="${range.last[range.side]}"]`)
      ?.focus({ preventScroll: true })
  }

  createEffect(
    on(
      () => props.focus,
      (note) => {
        if (!note || note.path !== props.path || note.source !== props.source) return
        const next = shape().locate(note)
        setMissing(next < 0)
        if (next < 0) return
        goToPage(next)
        queueMicrotask(() => {
          const button = surface?.querySelector<HTMLButtonElement>(
            `[data-side="${note.side}"][data-line="${note.start}"]`,
          )
          button?.focus({ preventScroll: true })
          button?.scrollIntoView({ block: "nearest" })
        })
      },
    ),
  )

  createEffect(on([() => props.line, shape], ([line, index]) => {
    if (!line || diff()) return
    const target = index.find(line, "additions")
    if (target < 0) return
    goToPage(target)
    queueMicrotask(() => {
      const row = surface?.querySelector<HTMLElement>(`[data-source-line="${line}"]`)
      if (!row?.isConnected) return
      row.scrollIntoView({ block: "center", inline: "nearest" })
    })
  }))

  async function copy() {
    const copied = await copyText(props.content).catch(() => false)
    clearTimeout(copyTimer)
    setCopyState(copied ? "copied" : "error")
    if (copied) copyTimer = setTimeout(() => setCopyState("idle"), 2000)
  }

  function gutter(row: CodeLine, side: ReviewSide) {
    const line = row[side]
    if (line === undefined) return <span class="gui-v2-review-gutter" aria-hidden="true" />
    const label =
      projectT("review.line").replace("{line}", String(line)) +
      (diff() ? ` · ${projectT(side === "deletions" ? "review.before" : "review.after")}` : "")
    return (
      <button
        type="button"
        class="gui-v2-review-gutter"
        data-line={line}
        data-side={side}
        aria-label={label}
        data-v2-tooltip={label + " · " + projectT("review.rangeHint")}
        onClick={(event) => pick(row, side, event.shiftKey)}
      >
        {line}
      </button>
    )
  }

  return (
    <Show
      when={!diff() || shape().hasHunk}
      fallback={
        <p class="gui-v2-project-state" data-slot="diff-empty">
          {projectT("changes.emptyPatch")}
        </p>
      }
    >
      <Show when={shape().pages > 1}>
        <div class="gui-v2-project-diffnav" data-slot="diff-window">
          <span class="gui-v2-project-diffrange">
            {projectWindow(page() * PAGE_LINES + 1, page() * PAGE_LINES + rows().length, shape().lines)}
          </span>
          <span class="gui-v2-project-diffpager">
            <button type="button" data-action="project-panel-diff-first" disabled={!page()} onClick={() => goToPage(0)}>
              {projectT("changes.first")}
            </button>
            <button
              type="button"
              data-action="project-panel-diff-prev"
              disabled={!page()}
              onClick={() => goToPage(page() - 1)}
            >
              {projectT("changes.prev")}
            </button>
            <button
              type="button"
              data-action="project-panel-diff-next"
              disabled={page() === shape().pages - 1}
              onClick={() => goToPage(page() + 1)}
            >
              {projectT("changes.next")}
            </button>
            <button
              type="button"
              data-action="project-panel-diff-last"
              disabled={page() === shape().pages - 1}
              onClick={() => goToPage(shape().pages - 1)}
            >
              {projectT("changes.last")}
            </button>
          </span>
          <button type="button" data-action="project-panel-diff-copy" onClick={() => void copy()}>
            {projectT(copyState() === "copied" ? "changes.copied" : diff() ? "changes.copy" : "review.copyFile")}
          </button>
          <Show when={copyState() === "error"}>
            <span data-slot="diff-copy-error" role="alert">
              {projectT("changes.copyFailed")}
            </span>
          </Show>
        </div>
      </Show>
      <Show when={missing()}>
        <div class="gui-v2-project-state" role="status">
          {projectT("review.missing")}
          <Show when={props.focus?.preview}>{(value) => <pre class="gui-v2-review-excerpt">{value()}</pre>}</Show>
        </div>
      </Show>
      <div
        class="gui-v2-project-pre gui-v2-project-diff gui-v2-syntax"
        data-slot={diff() ? "diff" : "file-text"}
        ref={(el) => {
          surface = el
          queueMicrotask(() => {
            if (el.isConnected) el.scrollTop = props.position.top
          })
        }}
        onScroll={(event) => (props.position.top = event.currentTarget.scrollTop)}
      >
        <For each={rows()}>
          {(row) => {
            const notes = createMemo(() => [
              ...(annotations().get(`deletions:${row.deletions}`) ?? []),
              ...(annotations().get(`additions:${row.additions}`) ?? []),
            ])
            const selected = () => {
              const target = location()
              const line = target && row[target.side]
              return (
                line !== undefined &&
                target &&
                row.hunk === selection()?.anchor.hunk &&
                line >= target.start &&
                line <= target.end
              )
            }
            return (
              <>
                <div
                  class="gui-v2-project-diff-line"
                  data-kind={row.kind}
                  data-selected={selected() || undefined}
                  data-source-line={diff() ? undefined : row.additions}
                  data-source-target={!diff() && props.line === row.additions || undefined}
                >
                  <Show when={props.review}>
                    <Show when={diff()}>{gutter(row, "deletions")}</Show>
                    {gutter(row, "additions")}
                  </Show>
                  <code><SyntaxText text={row.text || " "} prefix={diff() ? row.text[0] : undefined} tokens={syntax()?.get(row.index)} /></code>
                </div>
                <Show when={notes().length}>
                  <ReviewCommentList notes={notes()} review={props.review} />
                </Show>
                <Show when={selection()?.last.index === row.index && location()}>
                  {(place) => (
                    <ReviewCommentEditor
                      search={props.review?.search}
                      label={reviewLocation(place())}
                      value={body()}
                      onInput={setBody}
                      onSave={() => finish(true)}
                      onCancel={() => finish(false)}
                    />
                  )}
                </Show>
              </>
            )
          }}
        </For>
      </div>
    </Show>
  )
}
