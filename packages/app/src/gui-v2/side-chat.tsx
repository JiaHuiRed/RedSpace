import type { QuoteTarget } from "./side-dock"
import { guiV2Locale } from "./strings"
import { isImeKey } from "@redcode-ai/ui/hooks"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
  type ComponentProps,
} from "solid-js"
import { createStore } from "solid-js/store"
import { chatAvatarKey } from "@/utils/soul-avatar"
import { SessionSoul, type SessionSoulSummary } from "./session-soul"
import { SessionModelPicker } from "./session-model"
import { modelLocked, SIDE_TEXT_LIMIT, type SideChat, type SideThread, type SideTurn } from "./side-chat-store"
import { sideChatError, sideChatT as t } from "./side-chat.strings"
import { matchesSendShortcut, shortcutAria, workspaceSendBinding } from "./workspace-shortcuts"
import "./side-chat.css"

type PanelProps = {
  store: SideChat
  client: OpencodeClient
  mode: "code" | "chat"
  soul?: string
  companionID?: string
  companionName?: string
  onQuote: (text: string) => boolean
  canQuote: () => boolean
  daily?: QuoteTarget
}

const running = (thread: SideThread) => thread.messages.at(-1)?.status === "running"
const title = (thread: SideThread) => thread.title || t("new")

function Action(props: {
  action: string
  icon: ComponentProps<typeof Icon>["name"]
  label: string
  disabled?: boolean
  pressed?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      data-action={`side-chat-${props.action}`}
      aria-label={props.label}
      aria-pressed={props.pressed}
      data-v2-tooltip={props.label}
      disabled={props.disabled}
      onClick={() => props.onClick()}
    >
      <Icon name={props.icon} />
    </button>
  )
}

export function SideChatPanel(props: PanelProps) {
  const { store } = props
  const [deleting, setDeleting] = createSignal<string>()
  const tabs = createMemo(() => store.threads().filter((thread) => !thread.archived))
  const archives = createMemo(() => store.threads().filter((thread) => thread.archived))
  const history = () => !store.active() || store.history()
  let strip: HTMLDivElement | undefined

  createEffect(
    on(
      () => !history() && store.active()?.id,
      (id) => {
        setDeleting(undefined)
        if (!id) return
        // Move just the strip. scrollIntoView can move the surrounding main conversation.
        queueMicrotask(() => {
          const tab = strip?.querySelector<HTMLElement>('[aria-current="true"]')
          if (!tab || !strip) return
          const left = tab.offsetLeft - strip.scrollLeft
          if (left < 0) strip.scrollLeft += left
          else if (left + tab.offsetWidth > strip.clientWidth)
            strip.scrollLeft += left + tab.offsetWidth - strip.clientWidth
        })
      },
    ),
  )

  const tabStrip = () => (
    <div class="side-chat-tabs" role="group" aria-label={t("tabs")} ref={strip}
      onWheel={(event) => {
        const rail = event.currentTarget
        if (event.deltaX || event.shiftKey || event.ctrlKey || rail.scrollWidth <= rail.clientWidth) return
        rail.scrollLeft += event.deltaY
        event.preventDefault()
      }}>
      <For each={tabs()}>
        {(thread) => {
          const current = () => !history() && thread.id === store.active()?.id
          const status = () => (running(thread) ? t("running") : thread.unread ? t("unread") : undefined)
          const archiveLabel = () =>
            running(thread)
              ? t("archiveRunning")
              : thread.messages.length || thread.draft || thread.selection
                ? t("archive")
                : t("close")
          return (
            <div class="side-chat-tab" aria-current={current() ? "true" : undefined}>
              <button
                type="button"
                data-action="side-chat-select"
                data-unread={thread.unread || undefined}
                data-running={running(thread) || undefined}
                data-v2-tooltip={title(thread)}
                onClick={() => store.select(thread.id)}
              >
                <Show when={status()}>
                  <span class="side-chat-dot" role="img" aria-label={status()} />
                </Show>
                <span>{title(thread)}</span>
              </button>
              <Show when={current()}>
                <Action
                  action="archive"
                  icon="close-small"
                  label={archiveLabel()}
                  onClick={() => store.archive(thread.id)}
                />
              </Show>
            </div>
          )
        }}
      </For>
    </div>
  )

  return (
    <aside
      class="side-chat"
      data-slot="side-chat"
      aria-label={t("title")}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || isImeKey(event) || event.defaultPrevented) return
        event.preventDefault()
        event.stopPropagation()
        if (deleting()) setDeleting(undefined)
        else if (store.history() && store.active()) store.history(false)
        else store.hide()
      }}
    >
      <header class="side-chat-header">
        <Show when={props.daily && tabs().length > 0} fallback={
          <>
            <Icon name="prompt" />
            <h2>{props.daily ? t("history") : t("title")}</h2>
          </>
        }>
          {tabStrip()}
        </Show>
        <Action
          action="new"
          icon="plus"
          label={store.canCreate() ? t("new") : t("limit")}
          disabled={!store.canCreate()}
          onClick={() => store.create()}
        />
        <Action
          action="history"
          icon="archive"
          label={t("history")}
          pressed={history()}
          disabled={!store.active()}
          onClick={() => store.history(!history())}
        />
        <Show when={!props.daily}>
          <Action action="collapse" icon="chevron-double-right" label={t("collapse")} onClick={() => store.hide()} />
        </Show>
      </header>
      <Show when={!props.daily && tabs().length}>{tabStrip()}</Show>
      <Show when={!store.saved() || !store.canCreate()}>
        <p class="side-chat-alert" role="status">
          {!store.saved() ? t("unsaved") : t("limit")}
        </p>
      </Show>
      <Show
        when={!history() && store.active()}
        keyed
        fallback={
          <section class="side-chat-archives">
            <h3>{t("history")}</h3>
            <For each={archives()} fallback={<p>{t("emptyHistory")}</p>}>
              {(thread) => (
                <div class="side-chat-archive">
                  <span data-v2-tooltip={title(thread)}>{title(thread)}</span>
                  <Show
                    when={deleting() === thread.id}
                    fallback={
                      <>
                        <button type="button" data-action="side-chat-restore" onClick={() => store.restore(thread.id)}>
                          {t("restore")}
                        </button>
                        <Action
                          action="delete"
                          icon="trash"
                          label={t("delete")}
                          onClick={() => setDeleting(thread.id)}
                        />
                      </>
                    }
                  >
                    <button
                      type="button"
                      data-action="side-chat-confirm-delete"
                      onClick={() => {
                        store.remove(thread.id)
                        setDeleting(undefined)
                      }}
                    >
                      {t("confirm")}
                    </button>
                    <button type="button" onClick={() => setDeleting(undefined)}>
                      {t("cancel")}
                    </button>
                  </Show>
                </div>
              )}
            </For>
          </section>
        }
      >
        {(thread) => (
          <>
            <Settings {...props} thread={thread} />
            <Conversation thread={thread} store={store} daily={props.daily} canQuote={props.canQuote} onQuote={props.onQuote} />
          </>
        )}
      </Show>
    </aside>
  )
}

function Settings(props: PanelProps & { thread: SideThread }) {
  const { thread, store } = props
  const locked = () => thread.messages.length > 0
  const identity = () =>
    props.mode === "chat" ? (thread.companionID ?? props.companionID) : (thread.soul ?? props.soul)
  const cross = () => props.mode === "chat" && identity() !== props.companionID
  const companions = async (signal: AbortSignal): Promise<SessionSoulSummary[]> => {
    const { data } = await props.client.companion.list({ signal, throwOnError: true })
    return data.map((item) => ({
      id: item.id,
      avatarID: chatAvatarKey(item.id),
      displayName: item.name || item.id,
      name: item.name,
      commitPrefix: "",
    }))
  }
  return (
    <>
      <div class="side-chat-choices" data-v2-tooltip={modelLocked(thread) ? t("locked") : undefined}>
        <div>
          <span>{t(props.mode === "chat" ? "companion" : "soul")}</span>
          <SessionSoul
            client={props.client}
            current={identity()}
            onChange={(choice) => store.setPersona(choice)}
            sideChat={{
              get locked() {
                return locked()
              },
              parent: props.companionName || t("parent"),
              parentID: props.soul,
              title: props.mode === "chat" ? t("companion") : undefined,
              companions: props.mode === "chat" ? companions : undefined,
            }}
          />
        </div>
        <div>
          <span>{t("model")}</span>
          <SessionModelPicker
            client={props.client}
            directory={store.directory}
            initialModel={thread.model}
            initialVariant={thread.variant}
            sideChat={{
              get locked() {
                return modelLocked(thread)
              },
              placeholder: t("choose"),
              search: t("search"),
            }}
            onSelect={(model, variant) => {
              if (model) store.setModel(model, variant)
            }}
          />
        </div>
      </div>
      <div class="side-chat-settings">
        <Show
          when={cross()}
          fallback={
            <details data-slot="side-chat-context">
              <summary>
                <Icon name="chevron-right" size="small" />
                {t(store.context() ? "included" : "excluded")}
              </summary>
              <Show when={!locked() && thread.context}>
                <label class="side-chat-toggle">
                  <input
                    type="checkbox"
                    checked={thread.includeContext}
                    onChange={(event) => store.enableContext(event.currentTarget.checked)}
                  />
                  {t("context")}
                </label>
              </Show>
              <Show when={store.context()}>
                <div class="side-chat-preview">{store.context()}</div>
              </Show>
              <p>{t("scope")}</p>
            </details>
          }
        >
          <p class="side-chat-cross" data-slot="side-chat-cross">
            {t("cross")}
          </p>
        </Show>
      </div>
    </>
  )
}

type ConversationProps = Pick<PanelProps, "store" | "canQuote" | "onQuote" | "daily"> & { thread: SideThread }

function Conversation(props: ConversationProps) {
  const { thread, store } = props
  let log!: HTMLDivElement
  let input!: HTMLTextAreaElement
  let following = true
  const [state, set] = createStore<{
    selection?: { element: HTMLElement; text: string }
    receipt?: { turn: SideTurn; ok: boolean }
  }>({})
  const ready = () => !!(thread.model && thread.draft.trim() && !running(thread))
  const send = () => {
    if (!ready()) return
    following = true
    void store.send()
    input.focus({ preventScroll: true })
  }

  const last = () => thread.messages.at(-1)
  createEffect(
    on([last, () => last()?.status, () => last()?.answer], () => {
      queueMicrotask(() => {
        if (following && !state.selection) log.scrollTop = log.scrollHeight
      })
    }),
  )

  // Never treat a selection in the main reader, a question or another reply as a quote.
  function selection() {
    const range = document.getSelection()
    if (range?.rangeCount !== 1 || range.isCollapsed) return
    const { startContainer, endContainer } = range.getRangeAt(0)
    const element = (
      startContainer instanceof Element ? startContainer : startContainer.parentElement
    )?.closest<HTMLElement>('[data-slot="side-chat-answer"]')
    if (!element || !log.contains(element) || !element.contains(endContainer)) return
    const text = range.toString()
    if (text.trim()) return { element, text }
  }
  onMount(() => {
    if (thread.selection && !thread.draft) input.focus({ preventScroll: true })
    const update = () => set("selection", selection())
    document.addEventListener("selectionchange", update)
    onCleanup(() => document.removeEventListener("selectionchange", update))
  })

  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(timer))
  function passage(element: HTMLElement, turn: SideTurn) {
    const selected = selection()
    return selected?.element === element ? selected.text : turn.answer
  }
  function quote(element: HTMLElement, turn: SideTurn) {
    if (!props.canQuote()) return
    const ok = props.onQuote(passage(element, turn))
    set("receipt", { turn, ok })
    clearTimeout(timer)
    timer = setTimeout(() => set("receipt", undefined), 3500)
  }

  return (
    <>
      <div
        class="side-chat-log"
        ref={log}
        role="log"
        aria-label={t("title")}
        tabIndex={0}
        onScroll={() => {
          following = log.scrollHeight - log.clientHeight - log.scrollTop < 36
        }}
      >
        <For
          each={thread.messages}
          fallback={
            <div class="side-chat-empty">
              <Icon name="prompt" size="large" />
              <h3>{t("introduction")}</h3>
              <p>{t("description")}</p>
            </div>
          }
        >
          {(turn, index) => {
            let answer!: HTMLDivElement
            return (
              <article class="side-chat-turn" data-state={turn.status}>
                <div class="side-chat-question">
                  <Show when={turn.selection}>
                    <blockquote>{turn.selection}</blockquote>
                  </Show>
                  <div data-slot="side-chat-question">{turn.question}</div>
                </div>
                <div data-slot="side-chat-answer" ref={answer}>
                  {turn.answer}
                </div>
                <Show when={turn.answer && turn.status !== "running"}>
                  <div class="side-chat-quote">
                    <button
                      type="button"
                      data-action="side-chat-quote"
                      disabled={!props.canQuote()}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => quote(answer, turn)}
                    >
                      <Icon name="arrow-undo-down" size="small" />
                      {props.daily && props.canQuote() ? (guiV2Locale === "zh" ? "引用到工作区" : "Quote to workspace") : t(
                        !props.canQuote()
                          ? "quoteUnavailable"
                          : state.selection?.element === answer
                            ? "quoteSelection"
                            : "quote",
                      )}
                    </button>
                    <Show when={props.daily}>
                      {(target) => (
                        <button type="button" data-action="side-chat-quote-daily"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => target().insert(passage(answer, turn))}>
                          <Icon name="bubble-5" size="small" />{target().label}
                        </button>
                      )}
                    </Show>
                    <Show when={state.receipt?.turn === turn}>
                      <span role="status">{t(state.receipt?.ok ? "quoted" : "quoteError")}</span>
                    </Show>
                  </div>
                </Show>
                <Show when={turn.status === "running"}>
                  <div class="side-chat-status" role="status">
                    <span class="side-chat-dot" />
                    {t("running")}
                  </div>
                </Show>
                <Show when={turn.status === "stopped" || turn.status === "error"}>
                  <div class="side-chat-status" role="status">
                    {turn.status === "stopped" ? t("stopped") : sideChatError(turn.error)}
                    <Show when={index() === thread.messages.length - 1}>
                      <button
                        type="button"
                        data-action="side-chat-retry"
                        onClick={() => {
                          following = true
                          void store.retry()
                        }}
                      >
                        {t("retry")}
                      </button>
                    </Show>
                  </div>
                </Show>
              </article>
            )
          }}
        </For>
      </div>
      <div class="side-chat-compose">
        <Show when={thread.selection !== undefined}>
          <div class="side-chat-selection">
            <div>
              {t("selection")}
              <Action
                action="clear-selection"
                icon="close-small"
                label={t("clear")}
                onClick={() => store.clearSelection()}
              />
            </div>
            <textarea
              data-slot="side-chat-selection"
              rows={2}
              aria-label={t("selection")}
              maxlength={SIDE_TEXT_LIMIT}
              value={thread.selection ?? ""}
              onInput={(event) => store.setSelection(event.currentTarget.value)}
            />
          </div>
        </Show>
        <textarea
          ref={input}
          rows={2}
          data-slot="side-chat-input"
          aria-label={t("ask")}
          placeholder={t(thread.messages.length ? "followup" : "placeholder")}
          maxlength={SIDE_TEXT_LIMIT}
          value={thread.draft}
          onInput={(event) => store.draft(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (!matchesSendShortcut(event)) return
            event.preventDefault()
            event.stopPropagation()
            send()
          }}
        />
        <div class="side-chat-actions">
          <Show when={thread.draft.length >= SIDE_TEXT_LIMIT * 0.9}>
            <span>
              {thread.draft.length} / {SIDE_TEXT_LIMIT}
            </span>
          </Show>
          <Show
            when={running(thread)}
            fallback={
              <button
                type="button"
                aria-label={t("send")}
                data-v2-tooltip={t("send")}
                data-action="side-chat-send"
                disabled={!ready()}
                aria-keyshortcuts={shortcutAria(workspaceSendBinding())}
                onClick={send}
              >
                <Icon name="arrow-up" />
              </button>
            }
          >
            <Action action="stop" icon="stop" label={t("stop")} onClick={() => store.stop(thread.id)} />
          </Show>
        </div>
      </div>
      <Show when={!thread.messages.length}>
        <p class="side-chat-usage">{t("usage")}</p>
      </Show>
    </>
  )
}
