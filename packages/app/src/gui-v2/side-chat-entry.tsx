import { createSignal, onCleanup, onMount, Show } from "solid-js"
import { copyText } from "@redcode-ai/ui/clipboard"
import { markdownBody, selectionMarkdown } from "./selection-markdown"
import type { QuoteTarget } from "./side-dock"
import { guiV2Locale } from "./strings"
import { Portal } from "solid-js/web"
import { sideChatSelection } from "./side-chat-context"
import { SIDE_TEXT_LIMIT, type SideChat } from "./side-chat-store"
import { sideChatT as t } from "./side-chat.strings"

export function SideChatEntry(props: { store: SideChat }) {
  const label = () =>
    [
      props.store.visible() ? t("collapse") : t("open"),
      props.store.running() && t("running") + " " + props.store.running(),
      props.store.unread() && t("unread") + " " + props.store.unread(),
    ]
      .filter(Boolean)
      .join(" · ")

  return (
    <button
      type="button"
      class="reader-accessory-button"
      data-action="side-chat"
      data-v2-tooltip={label()}
      aria-label={label()}
      aria-expanded={props.store.visible()}
      onClick={() => props.store.toggle()}
    >
      <svg
        width="19"
        height="19"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.65"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M14 14H8L3 18V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2Z" />
        <path d="M8 17v1a1 1 0 0 0 1 1h7l5 3V10a2 2 0 0 0-2-2M6 7h7M6 10h4" />
      </svg>
      <Show when={props.store.running() || props.store.unread()}>
        <span aria-hidden="true" data-unread={!!props.store.unread()}>
          {props.store.unread() || props.store.running()}
        </span>
      </Show>
    </button>
  )
}

export function SideSelection(props: {
  store?: SideChat
  embedded?: boolean
  groupLabel?: string
  ask: (text: string) => boolean
  crossQuote?: QuoteTarget
  selection: (selection: Selection) => ReturnType<typeof sideChatSelection>
}) {
  const [popup, setPopup] = createSignal<{
    text: string
    range: Range
    markdown: boolean
    left: number
    top: number
    above: boolean
    result?: "copiedMarkdown" | "copyFailed"
  }>()
  const clear = () => setPopup(undefined)
  async function copy() {
    const value = popup()
    const selection = window.getSelection()
    if (!value || !selection?.rangeCount || selection.getRangeAt(0) !== value.range) return
    const markdown = selectionMarkdown(value.range)
    if (!markdown) return clear()
    // Prefer the async API here: the textarea fallback takes focus and replaces the selection.
    const copied = await (navigator.clipboard?.writeText
      ? navigator.clipboard.writeText(markdown).then(() => true, () => false)
      : copyText(markdown))
    if (popup() === value) setPopup({ ...value, result: copied ? "copiedMarkdown" : "copyFailed" })
  }
  function transfer(action: (text: string) => boolean) {
    const value = popup()
    if (!value || !action(value.text)) return
    window.getSelection()?.removeAllRanges()
    clear()
  }
  function update() {
    const selection = window.getSelection()
    if (!selection?.rangeCount || selection.isCollapsed) return clear()
    const value = props.selection(selection)
    if (!value) return clear()
    const markdown = !!markdownBody(value.range)
    if (!markdown && !props.store && !props.groupLabel && !props.crossQuote) return clear()
    const rect = value.range.getBoundingClientRect()
    const node = value.range.startContainer
    const area = (node instanceof Element ? node : node.parentElement)
      ?.closest('[data-slot="viewport"]')
      ?.getBoundingClientRect()
    if (!rect || rect.bottom < (area?.top ?? 0) || rect.top > (area?.bottom ?? window.innerHeight)) return clear()
    setPopup({
      ...value,
      markdown,
      left: Math.max(8, rect.left),
      above: rect.top > 84,
      top: rect.top > 84 ? rect.top - 6 : Math.min(rect.bottom + 6, window.innerHeight - 84),
    })
  }
  onMount(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") clear()
    }
    // Reader layout and unrelated nested scrolls can follow selectionchange.
    // Reposition a visible entry without bringing it back after Escape.
    let frame = 0
    const reposition = () => {
      if (!popup() || frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        if (popup()) update()
      })
    }
    document.addEventListener("selectionchange", update)
    document.addEventListener("keydown", escape)
    window.addEventListener("scroll", reposition, true)
    window.addEventListener("resize", reposition)
    onCleanup(() => {
      document.removeEventListener("selectionchange", update)
      document.removeEventListener("keydown", escape)
      window.removeEventListener("scroll", reposition, true)
      cancelAnimationFrame(frame)
      window.removeEventListener("resize", reposition)
    })
  })
  return (
    <Show when={popup()}>
      {(value) => (
        <Portal>
          <div class="side-selection-actions" style={{ "--selection-left": value().left + "px", top: value().top + "px" }}
            data-above={value().above}
            onMouseDown={(event) => event.preventDefault()}>
            <Show when={value().markdown}>
              <button type="button" data-action="copy-selection-markdown" aria-live="polite" onClick={copy}>
                {t(value().result ?? "copyMarkdown")}
              </button>
            </Show>
            <Show when={props.crossQuote}>
              {(target) => (
                <button type="button" data-action="selection-across" onClick={() => transfer(target().insert)}>
                  {target().label}
                </button>
              )}
            </Show>
            <Show when={props.groupLabel}>
              <button type="button" data-action="group-quote-selection" onClick={() => transfer(props.ask)}>{props.groupLabel}</button>
            </Show>
            <Show when={props.store}>
              {(store) => (
                <button type="button" data-action="side-chat-selection"
                  disabled={value().text.length > SIDE_TEXT_LIMIT || !store().canCreate()}
                  onClick={() => transfer(props.ask)}>
                  {value().text.length > SIDE_TEXT_LIMIT ? t("selectionTooLong")
                    : !store().canCreate() ? t("limit")
                    : props.embedded ? (guiV2Locale === "zh" ? "临时讨论" : "Discuss") : t("ask")}
                </button>
              )}
            </Show>
          </div>
        </Portal>
      )}
    </Show>
  )
}
