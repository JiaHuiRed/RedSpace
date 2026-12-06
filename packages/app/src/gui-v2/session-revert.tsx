import { createEffect, createSignal, For, onCleanup, Show } from "solid-js"
import { t } from "./strings"

export type RevertItem = { id: string; text: string }

// 回滚后的消息仍留在库里，只是移出当前分支；这里只列已加载窗口中仍在等待恢复的那些。
// 恢复动作属于阅读器：它要重设 revert 边界并同步草稿，组件只负责呈现和焦点交接。
export function SessionRevert(props: {
  items: readonly RevertItem[]
  busy: boolean
  restoring?: string
  onRestore: (id: string) => void
  onRestoreAll: () => void
  focusDraft: () => void
}) {
  const [open, setOpen] = createSignal(false)

  // 边界一变，旧列表已不再代表当前回滚点：收起，避免点到别的分支。
  createEffect(() => {
    const first = props.items[0]?.id
    props.items.length
    if (!first) return
    setOpen(false)
  })

  // Solid 先移除控件再摘 DOM：只在被移除的那个按钮确实持有焦点时，才交给邻居或草稿。
  function handoff(item: HTMLElement) {
    if (!item.contains(document.activeElement)) return
    const neighbor = (item.nextElementSibling ?? item.previousElementSibling) as HTMLElement | null
    queueMicrotask(() => {
      if (document.activeElement !== document.body) return
      const target = (item.isConnected ? item : neighbor)?.querySelector<HTMLButtonElement>("button:not(:disabled)")
      if (target?.isConnected) target.focus({ preventScroll: true })
      else props.focusDraft()
    })
  }

  return (
    <Show when={props.items.length > 0}>
      <div class="session-reader-revert" data-slot="revert-dock" role="group" aria-label={t("reader.revert.dock")}>
        <button
          type="button"
          class="session-reader-revert-toggle"
          data-action="toggle-revert-dock"
          aria-expanded={open()}
          onClick={() => setOpen((value) => !value)}
        >
          <span class="session-reader-revert-label">
            {t("reader.revert.dock")} · {props.items.length}
          </span>
          <span class="session-reader-revert-preview">{props.items[0]?.text}</span>
          <span class="session-reader-revert-mark" aria-hidden="true">
            {open() ? "▾" : "▸"}
          </span>
        </button>
        <Show when={open()}>
          <div class="session-reader-revert-body">
            <p class="session-reader-revert-hint">{t("reader.revert.dockHint")}</p>
            <ul class="session-reader-revert-list">
              <For each={props.items}>
                {(item) => (
                  <li
                    class="session-reader-revert-item"
                    data-message-id={item.id}
                    ref={(element) => onCleanup(() => handoff(element))}
                  >
                    <span class="session-reader-revert-text">{item.text}</span>
                    <button
                      type="button"
                      class="gui-v2-button"
                      data-action="restore-message"
                      disabled={props.busy}
                      aria-busy={props.restoring === item.id}
                      onClick={() => props.onRestore(item.id)}
                    >
                      {props.restoring === item.id ? t("reader.revert.restoring") : t("reader.revert.restore")}
                    </button>
                  </li>
                )}
              </For>
            </ul>
            <button
              type="button"
              class="gui-v2-button session-reader-revert-all"
              data-action="restore-all"
              disabled={props.busy}
              aria-busy={props.restoring === "all"}
              onClick={props.onRestoreAll}
            >
              {props.restoring === "all" ? t("reader.revert.restoring") : t("reader.revert.restoreAll")}
            </button>
          </div>
        </Show>
      </div>
    </Show>
  )
}
