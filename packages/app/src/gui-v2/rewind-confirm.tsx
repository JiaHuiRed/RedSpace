import { createUniqueId, onMount } from "solid-js"
import { guiV2Locale } from "./strings"

const copy = {
  en: {
    title: "Rewind to this message?",
    body: "This can stop the current reply and undo later edits in the working tree. This message goes back into the editor, replacing the current draft. You can restore the rewound messages before sending again.",
    cancel: "Cancel",
    confirm: "Rewind",
  },
  zh: {
    title: "回滚到这条消息？",
    body: "这会把该消息放回输入框，替换当前草稿。如果正在回复，会先停止；之后的工作区改动也可能被撤回。重新发送前，可以恢复已回滚的消息。",
    cancel: "取消",
    confirm: "确认回滚",
  },
  ja: {
    title: "このメッセージまで戻しますか？",
    body: "進行中の応答は停止し、それ以降の作業ツリーの変更が取り消される場合があります。このメッセージで現在の下書きを置き換えます。再送信する前なら、戻したメッセージを復元できます。",
    cancel: "キャンセル",
    confirm: "巻き戻す",
  },
}[guiV2Locale]

export function RewindConfirm(props: { onCancel: () => void; onConfirm: () => void }) {
  const id = createUniqueId()
  let dialog!: HTMLDialogElement
  onMount(() => dialog.showModal())
  const cancel = () => {
    dialog.close()
    props.onCancel()
  }

  return (
    <dialog
      class="session-reader-rewind-confirm"
      ref={dialog}
      role="alertdialog"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-body`}
      onCancel={(event) => {
        event.preventDefault()
        cancel()
      }}
    >
      <h2 id={`${id}-title`}>{copy.title}</h2>
      <p id={`${id}-body`}>{copy.body}</p>
      <footer>
        <button type="button" data-action="cancel-rewind" class="gui-v2-button" autofocus onClick={cancel}>
          {copy.cancel}
        </button>
        <button
          type="button"
          data-action="confirm-rewind"
          class="gui-v2-button"
          onClick={() => {
            dialog.close()
            props.onConfirm()
          }}
        >
          {copy.confirm}
        </button>
      </footer>
    </dialog>
  )
}
