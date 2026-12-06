// 输入框前缀触发：/ 只在整段文本开头出现，@ 只在光标前最近的词首出现。
// 纯函数，键盘与渲染都由调用方决定；这里只回答「现在该给什么候选」和「选中后怎么替换」。

export type Trigger = {
  kind: "command" | "mention"
  query: string
  /** 触发字符所在下标。 */
  start: number
  /** 光标位置，替换时从这里接上后面的文本。 */
  end: number
}

const COMMAND = /^\/([^\s/]*)$/

export function activeTrigger(value: string, caret: number): Trigger | undefined {
  if (caret < 0 || caret > value.length) return
  const before = value.slice(0, caret)

  // 命令只在整段文本的开头：允许用户继续敲参数，但一旦换行就不再是命令。
  const command = COMMAND.exec(before)
  if (command) return { kind: "command", query: command[1] ?? "", start: 0, end: caret }

  // 提及：光标前最近的 @，其后到光标之间不能有空白；@ 前面必须是行首或空白，
  // 这样邮箱地址和代码里的 a@b 不会误触发。
  const at = before.lastIndexOf("@")
  if (at < 0) return
  const head = before.slice(at + 1)
  if (/\s/.test(head)) return
  if (at > 0 && !/\s/.test(before[at - 1]!)) return
  return { kind: "mention", query: head, start: at, end: caret }
}

/** 选中候选后替换触发词；命令补一个空格方便继续敲参数，提及则整段换成给用户看的引用文本。 */
export function replaceTrigger(value: string, trigger: Trigger, insert: string): { value: string; caret: number } {
  const text = trigger.kind === "command" ? `/${insert} ` : insert
  const next = value.slice(0, trigger.start) + text + value.slice(trigger.end)
  return { value: next, caret: trigger.start + text.length }
}
