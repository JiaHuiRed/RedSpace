import { checksum } from "@redcode-ai/core/util/encode"
import { copyText } from "@redcode-ai/ui/clipboard"
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show, useContext } from "solid-js"
import { Identifier } from "@/utils/id"
import { projectT } from "./project-panel.strings"
import { ReviewCommentEditor, ReviewCommentList, reviewLocation } from "./review-comment-list"
import type { PendingComment, ReviewAnchor, ReviewComment, ReviewDraft, ReviewSource } from "./review-comments"
import { indexReviewLines, PAGE_LINES, type CodeLine, type ReviewSide } from "./review-lines"
import { SideDock } from "./side-dock"
import { WorkspaceInspector } from "./workspace-inspector"
import { codeOffset, createSourceNavigation, navT, targetAt, type NavigationAccess, type NavigationTarget } from "./source-navigation"
import { createSyntax, SyntaxText, type SyntaxGroup } from "./syntax-code"

export type ReadingPosition = { top: number; page: number }
type ReviewSelection = { target: NavigationTarget; anchor: ReviewAnchor }
type Range = { anchor: CodeLine; last: CodeLine; side: ReviewSide }

export function ReviewCode(props: {
  content: string
  path: string
  source: ReviewSource
  position: ReadingPosition
  line?: number
  review?: ReviewDraft
  focus?: ReviewAnchor
  restoreReview?: (anchor: ReviewAnchor) => void
  navigation?: NavigationAccess
}) {
  const inspector = useContext(WorkspaceInspector)
  const dock = useContext(SideDock)
  const daily = () => dock?.name() && dock.workspace() ? dock.toDaily() : undefined
  const [reviewSource, setReviewSource] = createSignal<ReviewSelection>()
  const diff = () => props.source !== "file"
  const enabled = () => !!props.navigation && (diff()
    ? !!(inspector?.openReviewSource && props.restoreReview)
    : !!inspector?.navigate)
  const navigation = createSourceNavigation({
    access: () => !diff() && enabled() ? props.navigation : undefined,
    path: () => props.path,
    content: () => props.content,
    open: (directory, next, origin) => inspector?.navigate?.(directory, next, origin),
  })
  function openReviewSource({ target, anchor }: ReviewSelection) {
    const access = props.navigation
    const restore = props.restoreReview
    if (!access || !restore || !inspector?.openReviewSource) return
    setReviewSource(undefined)
    inspector.openReviewSource(access.directory, target, () => restore(anchor))
  }
  function pickSymbol(event: MouseEvent, row: CodeLine, jump: boolean) {
    if (!enabled() || !row.additions) return
    if (jump && (event.button !== 0 || !(event.ctrlKey || event.metaKey))) return
    const offset = codeOffset(event, event.currentTarget as HTMLElement)
    const target = offset === undefined ? undefined : targetAt(props.path, row, diff(), offset)
    if (!target) return
    event.preventDefault()
    event.stopPropagation()
    // Even a byte-identical line may resolve differently after an import or
    // declaration elsewhere changes. Never feed snapshot coordinates to LSP.
    if (diff()) {
      const selected: ReviewSelection = {
        target,
        anchor: { path: target.path, source: props.source, side: "additions", start: target.line, end: target.line,
          ...(props.source === "latest" && { patchRow: row.index }),
          preview: shape().preview(row, row, "additions") },
      }
      if (jump) openReviewSource(selected)
      else setReviewSource(selected)
      return
    }
    navigation.select(target)
    if (jump) void navigation.run("definition")
  }
  createEffect(on([() => props.path, () => props.source, () => props.content], () => setReviewSource(undefined), { defer: true }))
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
  }, props.source === "file")
  const [selection, setSelection] = createSignal<Range>()
  const [activeEdit, setActiveEdit] = createSignal<PendingComment>()
  const body = () => activeEdit()?.text ?? ""
  const pending = createMemo(() => props.review?.edits().filter((entry) =>
    entry !== activeEdit() && entry.path === props.path && entry.source === props.source) ?? [])
  // 只在实际编辑或恢复时校验版本，避免为每次文件预览额外扫描全文。
  let revision: string | undefined
  const version = () => (revision ??= checksum(props.content) ?? "")
  function setBody(text: string) {
    const range = selection()
    const place = location()
    if (!range || !place) return
    const next = text ? { ...place, version: version(), anchor: range.anchor.index, last: range.last.index, text } : undefined
    props.review?.updateEdit(activeEdit(), next)
    setActiveEdit(next)
  }
  function resume(edit: PendingComment) {
    if (version() !== edit.version) return
    const rowAt = (n: number) => shape().rows(Math.floor(n / PAGE_LINES))[n % PAGE_LINES]
    const anchor = rowAt(edit.anchor)
    const last = rowAt(edit.last)
    if (!anchor || !last) return
    setActiveEdit(edit)
    setSelection({ anchor, last, side: edit.side })
    goToPage(Math.floor(edit.last / PAGE_LINES))
    queueMicrotask(() => surface?.querySelector(".gui-v2-review-editor")?.scrollIntoView({ block: "nearest" }))
  }
  const [missing, setMissing] = createSignal(false)
  const [copyState, setCopyState] = createSignal<"idle" | "copied" | "error">("idle")
  let surface: HTMLDivElement | undefined
  let copyTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(copyTimer))

  const annotations = createMemo(() => {
    const map = new Map<number, ReviewComment[]>()
    for (const note of props.review?.items() ?? []) {
      if (note.path !== props.path || note.source !== props.source) continue
      const key = shape().locateRow(note)
      if (key < 0) continue
      if (!map.has(key)) map.set(key, [])
      map.get(key)!.push(note)
    }
    return map
  })

  function goToPage(target: number) {
    const next = Math.min(Math.max(target, 0), shape().pages - 1)
    if (next === page()) return
    setReviewSource(undefined)
    props.position.page = next
    props.position.top = 0
    setPage(next)
    if (surface) surface.scrollTop = 0
  }

  function pick(row: CodeLine, side: ReviewSide, extend: boolean) {
    const previous = selection()
    const keep = extend && previous?.side === side && previous.anchor.hunk === row.hunk
    setMissing(false)
    if (!keep) {
      if (previous?.side === side && previous.last.index === row.index) return
      const saved = pending().find((entry) => entry.side === side && entry.anchor === row.index && entry.version === version())
      if (saved) return resume(saved)
      setActiveEdit(undefined)
    }
    setSelection({ anchor: keep ? previous.anchor : row, last: row, side })
    if (keep && body()) setBody(body())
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
        ...(props.source === "latest" && { patchRow: Math.min(range.anchor.index, range.last.index) }),
        id: Identifier.ascending("part"),
        comment: body().trim(),
        preview: shape().preview(range.anchor, range.last, range.side),
      })
    setBody("")
    setSelection(undefined)
    surface
      ?.querySelector<HTMLButtonElement>(`[data-review-row="${range.last.index}"] [data-side="${range.side}"]`)
      ?.focus({ preventScroll: true })
  }

  const focusRow = createMemo(() => {
    const note = props.focus
    if (note && note.path === props.path && note.source === props.source) return shape().locateRow(note)
  })
  createEffect(
    on(
      () => props.focus,
      (note) => {
        if (!note || note.path !== props.path || note.source !== props.source) return
        const target = focusRow()
        if (target === undefined) return
        setMissing(target < 0)
        if (target < 0) return
        goToPage(Math.floor(target / PAGE_LINES))
        queueMicrotask(() => {
          const button = surface?.querySelector<HTMLButtonElement>(
            `[data-review-row="${target}"] [data-side="${note.side}"]`,
          )
          button?.focus({ preventScroll: true })
          button?.scrollIntoView({ block: "nearest" })
        })
      },
    ),
  )

  createEffect(on([() => props.line, shape], ([line, index], previous) => {
    if (!line || diff()) return
    // Restoring the viewport must not remove the source-line marker or jump back to it.
    if (!previous && !props.review && (props.position.top || props.position.page)) return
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
      projectT("review.line", { line }) +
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
      <Show when={pending().length}>
        <div class="gui-v2-project-diffnav gui-v2-review-pending" data-slot="review-drafts">
          <For each={pending()}>{(edit) => (
            <Show when={edit.version === version()} fallback={
              <div class="gui-v2-review-editor">
                <label>{projectT("review.previous")} · {reviewLocation(edit)}
                  <textarea readOnly value={edit.text} onFocus={(e) => e.currentTarget.select()} />
                </label>
                <button type="button" onClick={() => props.review?.updateEdit(edit)}>{projectT("review.remove")}</button>
              </div>
            }>
              <button type="button" onClick={() => resume(edit)}>
                {projectT("review.unsaved")} · {reviewLocation(edit)}
              </button>
            </Show>
          )}</For>
        </div>
      </Show>
      <Show when={shape().pages > 1}>
        <div class="gui-v2-project-diffnav" data-slot="diff-window">
          <span class="gui-v2-project-diffrange">
            {projectT("changes.window", {
              start: page() * PAGE_LINES + 1,
              end: page() * PAGE_LINES + rows().length,
              total: shape().lines,
            })}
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
      <Show when={reviewSource()}>
        {(target) => (
          <div class="gui-v2-source-navigation" data-slot="review-source-navigation"
            onKeyDown={(event) => {
              if (event.key !== "Escape") return
              event.stopPropagation()
              setReviewSource(undefined)
            }}>
            <div class="gui-v2-source-navigation-head">
              <code>{target().target.symbol}</code>
              <button type="button" class="gui-v2-button" onClick={() => openReviewSource(target())}>{navT("openSource")}</button>
              <button type="button" class="gui-v2-button" aria-label={navT("close")} onClick={() => setReviewSource(undefined)}>×</button>
            </div>
            <small>{navT("reviewHint")}</small>
          </div>
        )}
      </Show>
      <Show when={navigation.state()}>
        {(state) => (
          <div class="gui-v2-source-navigation" data-slot="source-navigation" onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation()
              navigation.clear()
            }
          }}>
            <div class="gui-v2-source-navigation-head">
              <code>{state().target.symbol}</code>
              <button type="button" class="gui-v2-button" onClick={() => void navigation.run("definition")}>{navT("definition")}</button>
              <button type="button" class="gui-v2-button" onClick={() => void navigation.run("references")}>{navT("references")}</button>
              <button type="button" class="gui-v2-button" aria-label={navT("close")} onClick={navigation.clear}>×</button>
            </div>
            <Show when={state().status !== "ready" && (state().status !== "ok" || !state().locations?.length)}>
              <div role="status">
                {state().status === "ok" ? navT("empty") : navT(state().status as "loading" | "unsupported" | "stale" | "unavailable")}
              </div>
            </Show>
            <Show when={state().locations?.length}>
              <ul aria-label={navT("references")}>
                <For each={state().locations}>
                  {(target) => <li><button type="button" class="gui-v2-button" onClick={() => navigation.open(target)}>
                    <code>{target.path}:{target.line}:{target.column}</code>
                  </button></li>}
                </For>
              </ul>
              <Show when={state().limited}>{navT("limited")}</Show>
            </Show>
          </div>
        )}
      </Show>
      <div
        class="gui-v2-project-pre gui-v2-project-diff gui-v2-syntax"
        data-slot={diff() ? "diff" : "file-text"}
        aria-busy={syntax.pending() || undefined}
        aria-description={enabled() ? navT(diff() ? "reviewHint" : "hint") : undefined}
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
            const notes = createMemo(() => annotations().get(row.index) ?? [])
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
                  data-review-row={row.index}
                  data-selected={selected() || undefined}
                  data-review-target={diff() && focusRow() === row.index || undefined}
                  data-source-line={diff() ? undefined : row.additions}
                  data-source-target={!diff() && props.line === row.additions || undefined}
                >
                  <Show when={props.review}>
                    <Show when={diff()}>{gutter(row, "deletions")}</Show>
                    {gutter(row, "additions")}
                  </Show>
                  <code
                    onClick={(event) => pickSymbol(event, row, true)}
                    onContextMenu={(event) => pickSymbol(event, row, false)}
                  ><SyntaxText text={row.text || " "} prefix={diff() ? row.text[0] : undefined} tokens={syntax()?.get(row.index)} /></code>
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
                      quote={daily() && {
                        label: daily()!.label,
                        insert: () => {
                          const range = selection()!
                          const excerpt = shape().preview(range.anchor, range.last, range.side)
                          const text = [props.navigation?.directory, reviewLocation(place()), excerpt, body().trim()].filter(Boolean).join("\n")
                          if (daily()?.insert(text)) {
                            setBody("")
                            setSelection(undefined)
                          }
                        },
                      }}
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
