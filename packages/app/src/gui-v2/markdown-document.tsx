import { Markdown } from "@redcode-ai/ui/markdown"
import { createEffect, createSignal, createUniqueId, For, on, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { projectT } from "./project-panel.strings"
import "./markdown-document.css"

type Heading = { id: string; text: string; level: number }

function headingSlug(text: string) {
  return (
    text
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "section"
  )
}

function sameHeadings(current: Heading[], next: Heading[]) {
  return (
    current.length === next.length &&
    current.every((item, index) => {
      const other = next[index]
      return item.id === other?.id && item.text === other.text && item.level === other.level
    })
  )
}

function keepVisible(container: HTMLElement | null | undefined, target: HTMLElement | null | undefined) {
  if (!container || !target) return
  const outer = container.getBoundingClientRect()
  const inner = target.getBoundingClientRect()
  if (inner.top < outer.top + 4) container.scrollTop += inner.top - outer.top - 4
  else if (inner.bottom > outer.bottom - 4) container.scrollTop += inner.bottom - outer.bottom + 4
}

export function MarkdownDocument(props: { text: string; cacheKey?: string }) {
  const prefix = `markdown-${createUniqueId()}`
  const [state, setState] = createStore<{ entries: Heading[]; active: string }>({ entries: [], active: "" })
  const nodes = new Map<string, HTMLHeadingElement>()
  const [content, setContent] = createSignal<HTMLDivElement>()
  const [outline, setOutline] = createSignal<HTMLElement>()
  let scheduled = false
  let disposed = false

  function syncHeadings() {
    const root = content()
    if (!root || disposed) return
    const previous = new Set(nodes.keys())
    const next = Array.from(root.querySelectorAll<HTMLHeadingElement>("h1, h2, h3, h4, h5, h6")).map(
      (node, index): Heading => {
        const text = node.textContent?.replace(/\s+/g, " ").trim() || projectT("file.markdownHeading")
        const id = `${prefix}-${headingSlug(text)}-${index}`
        node.id = id
        node.dataset.markdownHeading = id
        nodes.set(id, node)
        return { id, text, level: Number(node.tagName.slice(1)) }
      },
    )
    for (const id of previous) if (!next.some((item) => item.id === id)) nodes.delete(id)
    if (!sameHeadings(state.entries, next)) {
      setState("entries", next)
      if (!next.some((item) => item.id === state.active)) setState("active", next[0]?.id ?? "")
    }
    updateActive()
  }

  function scheduleSync() {
    if (scheduled || disposed) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      syncHeadings()
    })
  }

  function updateActive() {
    const root = content()
    if (!root || state.entries.length === 0) return
    const threshold = root.getBoundingClientRect().top + 28
    let active = state.entries[0]!.id
    for (const entry of state.entries) {
      const node = nodes.get(entry.id)
      if (!node) continue
      if (node.getBoundingClientRect().top <= threshold) active = entry.id
      else break
    }
    if (active !== state.active) setState("active", active)
  }

  function jump(id: string) {
    const root = content()
    const node = nodes.get(id)
    if (!root || !node) return
    const top = root.scrollTop + node.getBoundingClientRect().top - root.getBoundingClientRect().top - 12
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    if (root.scrollTo) root.scrollTo({ top, behavior: reduceMotion ? "auto" : "smooth" })
    else root.scrollTop = top
    setState("active", id)
  }

  createEffect(() => {
    const root = content()
    if (!root) return
    const observer = new MutationObserver(scheduleSync)
    observer.observe(root, { childList: true, subtree: true, characterData: true })
    syncHeadings()
    onCleanup(() => observer.disconnect())
  })

  createEffect(
    on(
      () => props.text,
      () => {
        nodes.clear()
        setState({ entries: [], active: "" })
        scheduleSync()
      },
    ),
  )

  createEffect(() => {
    const id = state.active
    if (!id) return
    const root = outline()
    keepVisible(root, root?.querySelector<HTMLElement>(`[data-heading-id="${id}"]`))
  })

  onCleanup(() => {
    disposed = true
    nodes.clear()
  })

  return (
    <div class="gui-v2-file-preview-body gui-v2-markdown-reader" data-slot="file-markdown">
      <div class="gui-v2-markdown-document gui-v2-markdown-prose" ref={setContent} onScroll={updateActive}>
        <Markdown text={props.text} cacheKey={props.cacheKey} />
      </div>
      <Show when={state.entries.length > 1}>
        <nav class="gui-v2-markdown-outline" aria-label={projectT("file.markdownOutline")} ref={setOutline}>
          <p class="gui-v2-markdown-outline-title">{projectT("file.markdownOutline")}</p>
          <div class="gui-v2-markdown-outline-list">
            <For each={state.entries}>
              {(entry) => (
                <button
                  type="button"
                  data-heading-id={entry.id}
                  data-level={entry.level}
                  aria-current={state.active === entry.id ? "location" : undefined}
                  title={entry.text}
                  onClick={() => jump(entry.id)}
                >
                  {entry.text}
                </button>
              )}
            </For>
          </div>
        </nav>
      </Show>
    </div>
  )
}
