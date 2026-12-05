import { onMount, Show } from "solid-js"
import type { ReaderHandoff } from "./handoff"
import { t } from "./strings"
import "./handoff.css"

// 返回 V1 前的确认层：只说明原稿留在 V2、不会自动导入或重发。
// 正文、附件名与未确认 ID 都不进入这里或凭条，避免复制用户内容。
export function GuiV2HandoffPrompt(props: {
  pending: ReaderHandoff
  failed?: boolean
  onStay: () => void
  onReturn: () => void
}) {
  let dialog!: HTMLDialogElement
  onMount(() => dialog.showModal())

  return (
    <dialog
      ref={dialog}
      class="gui-v2-handoff"
      data-slot="v2-handoff"
      aria-labelledby="gui-v2-handoff-title"
      onCancel={props.onStay}
    >
      <div class="gui-v2-handoff-card">
        <h2 id="gui-v2-handoff-title">{t("handoff.title")}</h2>
        <p class="gui-v2-handoff-body">{t("handoff.body")}</p>
        <ul class="gui-v2-handoff-points">
          <Show when={props.pending.hasDraft}>
            <li>{t("handoff.draft")}</li>
          </Show>
          <Show when={props.pending.hasUnconfirmed}>
            <li>{t("handoff.unconfirmed")}</li>
          </Show>
          <Show when={props.pending.session}>
            <li>{t("handoff.session")}</li>
          </Show>
        </ul>
        <Show when={props.failed}>
          <p class="gui-v2-handoff-error" role="alert" data-slot="handoff-failed">
            {t("handoff.failed")}
          </p>
        </Show>
        <div class="gui-v2-handoff-actions">
          <button autofocus type="button" class="gui-v2-button" data-action="handoff-stay" onClick={props.onStay}>
            {t("handoff.stay")}
          </button>
          <button type="button" class="gui-v2-button" data-action="handoff-return" onClick={props.onReturn}>
            {t("handoff.return")}
          </button>
        </div>
      </div>
    </dialog>
  )
}
