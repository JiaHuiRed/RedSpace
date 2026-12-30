import { createUniqueId, onMount, type JSX } from "solid-js"
import { guiV2Locale } from "./strings"

export function SessionConfirm(props: {
  action: "rewind" | "run-file" | "revise" | "permission-scope"
  title: string
  children: JSX.Element
  confirm: string
  busy?: boolean
  disabled?: boolean
  primary?: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  const id = createUniqueId()
  let dialog!: HTMLDialogElement
  onMount(() => dialog.showModal())
  const cancel = () => {
    if (props.busy) return
    dialog.close()
    props.onCancel()
  }

  return (
    <dialog
      class="session-reader-confirm"
      ref={dialog}
      role="alertdialog"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-body`}
      onCancel={(event) => {
        event.preventDefault()
        cancel()
      }}
    >
      <h2 id={`${id}-title`}>{props.title}</h2>
      <p id={`${id}-body`}>{props.children}</p>
      <footer>
        <button
          type="button"
          data-action={`cancel-${props.action}`}
          class="gui-v2-button"
          disabled={props.busy}
          autofocus={!props.primary}
          onClick={cancel}
        >
          {guiV2Locale === "zh" ? "取消" : "Cancel"}
        </button>
        <button
          type="button"
          data-action={`confirm-${props.action}`}
          class="gui-v2-button"
          classList={{ "session-reader-confirm-action": !props.primary }}
          data-tone={props.primary ? "primary" : undefined}
          disabled={props.busy || props.disabled}
          onClick={() => {
            if (props.action !== "revise") dialog.close()
            props.onConfirm()
          }}
        >
          {props.confirm}
        </button>
      </footer>
    </dialog>
  )
}
