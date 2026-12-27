import { createSignal, Show } from "solid-js"
import { SessionConfirm } from "./session-confirm"
import { guiV2Locale, t } from "./strings"

const copy = {
  en: {
    title: "Rewind to this message?",
    body: "This can stop the current reply and undo later edits in the working tree. This message goes back into the editor, replacing the current draft. You can restore the rewound messages before sending again.",
    confirm: "Rewind",
    edit: "Send as a new version with the original attachments and model. Your files and current draft stay as they are.",
    undo: "Undo this turn’s file changes only. Messages and your draft stay in place. You can restore the files here.",
    restore: "Restore this turn’s files without changing messages or your draft.",
  },
  zh: {
    title: "回滚到这条消息？",
    body: "这会把该消息放回输入框，替换当前草稿。如果正在回复，会先停止；之后的工作区改动也可能被撤回。重新发送前，可以恢复已回滚的消息。",
    confirm: "确认回滚",
    edit: "沿用原附件和模型，发为新版本。保留工作区文件和当前草稿。",
    undo: "只撤销这一轮的文件改动，保留对话和草稿。之后可以在这里恢复文件。",
    restore: "恢复这一轮撤销的文件改动，保留对话和草稿。",
  },
}[guiV2Locale]

export function RewindConfirm(props: { onCancel: () => void; onConfirm: () => void }) {
  return (
    <SessionConfirm action="rewind" title={copy.title} confirm={copy.confirm} {...props}>
      {copy.body}
    </SessionConfirm>
  )
}

export type Revision = { action: "edit"; text: string } | { action: "undo-files" | "restore-files" }

export function RevisionConfirm(props: {
  revision: Revision
  busy: boolean
  error?: string
  onCancel: () => void
  onConfirm: (revision: Revision) => void
}) {
  const revision = props.revision
  const [value, setValue] = createSignal(revision.action === "edit" ? revision.text : "")
  const kind = revision.action === "edit" ? "edit" : revision.action === "undo-files" ? "undo" : "restore"
  const label = t(`reader.revise.${kind}`)
  return (
    <SessionConfirm
      action="revise"
      title={label}
      confirm={label}
      primary={kind === "edit"}
      busy={props.busy}
      disabled={kind === "edit" && !value().trim()}
      onCancel={props.onCancel}
      onConfirm={() => props.onConfirm(kind === "edit" ? { action: "edit", text: value() } : revision)}
    >
      {copy[kind]}
      <Show when={kind === "edit"}>
        <textarea
          class="session-reader-queue-editor"
          data-slot="revision-text"
          aria-label={label}
          autofocus
          disabled={props.busy}
          value={value()}
          onInput={(event) => setValue(event.currentTarget.value)}
        />
      </Show>
      <Show when={props.error}><span role="alert">{props.error}</span></Show>
    </SessionConfirm>
  )
}
