import { isImeKey } from "@redcode-ai/ui/hooks"
import { readCommentPart } from "@/utils/comment-note"
import type { FilePart, Message, OpencodeClient, TextPart } from "@redcode-ai/sdk/v2/client"
import { createMemo, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { projectT } from "./project-panel.strings"
import type { SessionFeedRow } from "./session-feed"
import { t } from "./strings"
import { windowDrafts } from "./draft-storage"

// The feed owns the transcript. Only unclaimed user messages in the loaded window are actionable.
function waitingDelivery(info: Message) {
  if (info.role !== "user") return
  return info.delivery === "queued" || info.delivery === "pending_steer" ? info.delivery : undefined
}

// Match the part edited by Session.editQueuedMessage, not the truncated preview or a synthetic note.
function queuedTextPart(row: SessionFeedRow) {
  return row.parts.find((part): part is TextPart => part.type === "text" && !part.synthetic && !part.ignored)
}

// 预览取第一行非空正文；只有附件或行评时说明它是什么，与 V1 队列条目的摘要口径一致。
function preview(row: SessionFeedRow) {
  const line = queuedTextPart(row)
    ?.text.match(/\S[^\r\n]*/)?.[0]
    .trimEnd()
  return (
    line ??
    row.parts.find((part): part is FilePart => part.type === "file")?.filename ??
    (row.parts.some((part) => !!readCommentPart(part)) ? projectT("review.label") : t("reader.file"))
  )
}

type Action = "edit" | "withdraw"

type QueueState = {
  // 服务端已确认不再等待的消息：事件回流前先摘掉，避免同一条被重复操作。
  gone: ReadonlySet<string>
  pending: { id: string; action: Action } | undefined
  editing: Record<string, string | undefined>
  error?: { id: string; message: string }
  notice?: string
}

const queueDrafts = windowDrafts<ReturnType<typeof createStore<QueueState>>>()

export function SessionQueue(props: {
  client: OpencodeClient
  directory: string
  sessionID: string
  rows: readonly SessionFeedRow[]
  // 服务端已确认这条消息作废：同一消息的本地未确认副本也不再对账。
  onWithdrawn?: (messageID: string) => void
  focusDraft: () => void
}) {
  const saved = queueDrafts(props.client, JSON.stringify([props.directory, props.sessionID]))
  const store = saved.read() ?? createStore<QueueState>({
    gone: new Set(),
    pending: undefined,
    editing: {},
  })
  const [state, setState] = store
  let list: HTMLUListElement | undefined
  let disposed = false
  onCleanup(() => {
    disposed = true
    saved.write(state.pending || Object.keys(state.editing).length ? store : undefined)
  })

  const waiting = createMemo(() => props.rows.filter((row) => waitingDelivery(row.info)))
  const items = createMemo(() => waiting().filter((row) => !state.gone.has(row.info.id)))
  const retire = (id: string) =>
    setState(
      "gone",
      (old) =>
        new Set(
          waiting()
            .map((row) => row.info.id)
            .filter((key) => key === id || old.has(key)),
        ),
    )

  // Solid disposes controls before removing their DOM. Only hand off focus if those controls
  // owned it and the user hasn't since moved to the composer or another workspace.
  function handoff(item: HTMLLIElement) {
    if (!item.contains(document.activeElement)) return
    const neighbor = item.nextElementSibling ?? item.previousElementSibling
    queueMicrotask(() => {
      if (disposed || document.activeElement !== document.body) return
      const target = item.isConnected
        ? item.querySelector<HTMLButtonElement>('[data-action="queue-edit"]:not(:disabled)')
        : (neighbor?.isConnected ? neighbor : list)?.querySelector<HTMLElement>("textarea, button:not(:disabled)")
      if (target?.isConnected) target.focus({ preventScroll: true })
      else props.focusDraft()
    })
  }

  async function run(id: string, action: Action, text?: string) {
    if (state.pending) return
    const params = { sessionID: props.sessionID, messageID: id, directory: props.directory }
    setState({ pending: { id, action }, error: undefined, notice: undefined })
    try {
      const result = action === "withdraw"
        ? await props.client.session.cancelQueuedMessage(params, { throwOnError: false })
        : await props.client.session.editQueuedMessage({ ...params, text: text ?? "" }, { throwOnError: false })
      const status = result.response.status
      if (status === 404) {
        retire(id)
        // The session itself can be missing. Do not discard a recoverable local send on a 404.
        if (action === "withdraw") setState("notice", t("reader.queue.gone"))
        return
      }
      if (status === 409) {
        // A reservation may be released without a message event. Leave the item and its edit
        // in place until the feed says otherwise; the next explicit attempt may succeed.
        setState("error", { id, message: t("reader.queue.conflict") })
        return
      }
      if (result.error) throw result.error
      if (action === "edit") {
        // 新正文等 message.part.updated 回流；条目留在原处，不就地改写预览。
        setState("editing", id, undefined)
        return
      }
      retire(id)
      if (!disposed) props.onWithdrawn?.(id)
    } catch {
      // 网络或服务端失败时状态未知：条目原样保留，等事件回流或用户重试，不猜结果。
      setState("error", { id, message: t("reader.queue.failed") })
    } finally {
      setState("pending", undefined)
    }
  }

  // 写入仍按会话串行。已被领走的消息只能取回修改稿，不能再提交。
  const detached = createMemo(() => {
    return Object.keys(state.editing).filter((id) => state.pending?.id !== id && !items().some((row) => row.info.id === id))
  })

  return (
    <>
      <Show when={items().length || detached().length}>
        <ul class="session-reader-queue" data-slot="queue" aria-label={t("reader.queue.waiting")} ref={list}>
          <For each={items()}>
            {(row) => (
              <QueueItem
                row={row}
                state={state}
                handoff={handoff}
                onWithdraw={() => void run(row.info.id, "withdraw")}
                onSave={(text) => void run(row.info.id, "edit", text)}
                onStartEdit={(text) =>
                  setState("editing", row.info.id, text)
                }
                onEditInput={(text) => setState("editing", row.info.id, text)}
                onCancelEdit={() => setState("editing", row.info.id, undefined)}
              />
            )}
          </For>
          <For each={detached()}>
            {(id) => (
              <li class="session-reader-queue-item">
                <span class="session-reader-queue-notice" data-slot="queue-notice" role="status">{t("reader.queue.gone")}</span>
                <textarea class="session-reader-queue-editor" data-slot="queue-copy" rows={2} readOnly
                  aria-label={t("reader.queue.gone")} value={state.editing[id]} onFocus={(e) => e.currentTarget.select()} />
                <button type="button" class="gui-v2-button" onClick={() => setState("editing", id, undefined)}>
                  {t("reader.queue.cancel")}
                </button>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <Show when={state.notice}>
        {(message) => (
          <p class="session-reader-queue-notice" role="status" data-slot="queue-notice">
            {message()}
          </p>
        )}
      </Show>
    </>
  )
}

function QueueItem(props: {
  row: SessionFeedRow
  state: QueueState
  handoff: (item: HTMLLIElement) => void
  onWithdraw: () => void
  onStartEdit: (text: string) => void
  onEditInput: (text: string) => void
  onSave: (text: string) => void
  onCancelEdit: () => void
}) {
  const id = props.row.info.id
  const editable = createMemo(() => queuedTextPart(props.row))
  const editing = () => props.state.editing[id] !== undefined
  const text = () => props.state.editing[id] ?? ""
  const stateLabel = () => t(waitingDelivery(props.row.info) === "queued" ? "reader.queue" : "reader.queue.next")
  const locked = () => !!props.state.pending
  const updating = () => props.state.pending?.id === id
  const error = () => props.state.error?.id === id && props.state.error.message
  const files = createMemo(() =>
    props.row.parts.flatMap((part) => (part.type === "file" ? [part.filename || t("reader.file")] : [])),
  )
  let item!: HTMLLIElement
  onCleanup(() => props.handoff(item))

  return (
    <li
      class="session-reader-queue-item"
      data-slot="queue-item"
      data-message-id={id}
      data-state={waitingDelivery(props.row.info)}
      data-editing={editing() ? "" : undefined}
      data-updating={updating() ? "" : undefined}
      ref={item}
    >
      <span class="session-reader-queue-state">{stateLabel()}</span>
      <Show
        when={editing()}
        fallback={
          <>
            <span class="session-reader-queue-text" data-slot="queue-text">
              {updating() ? t("reader.queue.busy") : preview(props.row)}
            </span>
            <span class="session-reader-queue-actions">
              <button
                type="button"
                class="gui-v2-button"
                data-action="queue-edit"
                disabled={!editable()}
                aria-disabled={updating() || undefined}
                data-v2-tooltip={editable() ? undefined : t("reader.queue.textOnly")}
                onClick={() => !updating() && editable() && props.onStartEdit(editable()!.text)}
              >
                {t("reader.queue.edit")}
              </button>
              <button
                type="button"
                class="gui-v2-button"
                data-action="queue-withdraw"
                aria-disabled={locked() || undefined}
                onClick={props.onWithdraw}
              >
                {t("reader.queue.withdraw")}
              </button>
            </span>
          </>
        }
      >
        <textarea
          class="session-reader-queue-editor"
          data-slot="queue-editor"
          rows={2}
          aria-label={t("reader.queue.edit")}
          value={text()}
          readOnly={updating()}
          ref={(el) => {
            queueMicrotask(() => el.isConnected && el.focus({ preventScroll: true }))
            onCleanup(() => props.handoff(item))
          }}
          onInput={(event) => props.onEditInput(event.currentTarget.value)}
          onKeyDown={(event) => {
            // 队列编辑不触发工作区快捷键；Escape 放弃修改，Ctrl/Cmd+Enter 保存。
            event.stopPropagation()
            // 组词中的按键只属于输入法：Enter 确认候选词，Escape 取消候选。
            if (updating() || isImeKey(event)) return
            if (event.key === "Escape") {
              event.preventDefault()
              props.onCancelEdit()
            } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
              event.preventDefault()
              if (!locked() && text().trim()) props.onSave(text())
            }
          }}
        />
        {/* 编辑只改正文；随消息排队的附件原样保留，这里点名，免得以为被丢掉。 */}
        <Show when={files().length}>
          <p class="session-reader-queue-files" data-slot="queue-files">
            {files().join(", ")}
          </p>
        </Show>
        <span class="session-reader-queue-actions">
          <button
            type="button"
            class="gui-v2-button"
            data-action="queue-save"
            data-tone="primary"
            disabled={!text().trim()}
            aria-disabled={locked() || undefined}
            onClick={() => props.onSave(text())}
          >
            {t("reader.queue.save")}
          </button>
          <button
            type="button"
            class="gui-v2-button"
            data-action="queue-cancel"
            aria-disabled={updating() || undefined}
            onClick={() => !updating() && props.onCancelEdit()}
          >
            {t("reader.queue.cancel")}
          </button>
        </span>
      </Show>
      <Show when={error()}>
        {(message) => (
          <p class="session-reader-queue-error" role="alert">
            {message()}
          </p>
        )}
      </Show>
    </li>
  )
}
