// 输入框上方的候选列表：/ 命令与 @ 文件共用一份渲染，键盘焦点留在 textarea。
import { For, Show } from "solid-js"
import { t } from "./strings"

export type CompletionItem = { id: string; label: string; detail?: string }

export function ComposerCompletion(props: {
  kind: "command" | "mention"
  items: CompletionItem[]
  active: number
  loading: boolean
  failed?: boolean
  passive: boolean
  onPick: (item: CompletionItem) => void
  onHover: (index: number) => void
}) {
  return (
    <div
      class="composer-completion"
      data-slot="composer-completion"
      data-kind={props.kind}
      data-passive={props.passive || undefined}
      role="listbox"
      aria-label={props.kind === "command" ? t("reader.command") : t("reader.mention")}
    >
      <Show
        when={props.items.length > 0}
        fallback={
          <p class="composer-completion-empty" data-slot="composer-completion-empty">
            {props.failed ? t("compose.fileLookupFailed") : props.loading
              ? t("reader.completion.loading")
              : props.kind === "command"
                ? t("reader.command.unknown")
                : t("reader.completion.none")}
          </p>
        }
      >
        <For each={props.items}>
          {(item, index) => (
            <button
              type="button"
              role="option"
              aria-selected={index() === props.active}
              class="composer-completion-item"
              data-item-id={item.id}
              data-active={index() === props.active ? "" : undefined}
              // mousedown 抢焦点会让 textarea 失焦、光标位置丢失；按下就选，但不移动焦点。
              onMouseDown={(event) => {
                event.preventDefault()
                props.onPick(item)
              }}
              onMouseEnter={() => props.onHover(index())}
            >
              <span class="composer-completion-label">{item.label}</span>
              <Show when={item.detail}>
                <span class="composer-completion-detail">{item.detail}</span>
              </Show>
            </button>
          )}
        </For>
      </Show>
    </div>
  )
}
