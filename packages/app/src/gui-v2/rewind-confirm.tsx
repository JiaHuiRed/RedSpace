import { SessionConfirm } from "./session-confirm"
import { guiV2Locale } from "./strings"

const copy = {
  en: {
    title: "Rewind to this message?",
    body: "This can stop the current reply and undo later edits in the working tree. This message goes back into the editor, replacing the current draft. You can restore the rewound messages before sending again.",
    confirm: "Rewind",
  },
  zh: {
    title: "回滚到这条消息？",
    body: "这会把该消息放回输入框，替换当前草稿。如果正在回复，会先停止；之后的工作区改动也可能被撤回。重新发送前，可以恢复已回滚的消息。",
    confirm: "确认回滚",
  },
}[guiV2Locale]

export function RewindConfirm(props: { onCancel: () => void; onConfirm: () => void }) {
  return (
    <SessionConfirm action="rewind" title={copy.title} confirm={copy.confirm} {...props}>
      {copy.body}
    </SessionConfirm>
  )
}
