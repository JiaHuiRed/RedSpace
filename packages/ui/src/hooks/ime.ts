// 首次按键前就要收到 compositionstart。滚动保护和键盘共用同一组监听。
// 输入框失焦或窗口切换可能没有 compositionend，迟到的结束事件也不应清掉新输入框的状态。
let composing: Node | null = null

if (typeof document !== "undefined") {
  const end = (event: Event) => {
    if (event.target === composing) composing = null
  }
  document.addEventListener(
    "compositionstart",
    (event) => {
      composing = event.target instanceof Node ? event.target : null
    },
    true,
  )
  document.addEventListener("compositionend", end, true)
  document.addEventListener("focusout", end, true)
  document.defaultView?.addEventListener("blur", () => {
    composing = null
  })
}

// 滚动保护查询整个文档，输入框和表单只关心自身的组合输入。
export function imeComposing(target?: EventTarget | null) {
  if (composing && !composing.isConnected) composing = null
  return composing !== null && (target === undefined || (target instanceof Node && target.contains(composing)))
}

// 部分浏览器在 compositionend 后才送出 229。只跳过当次事件，下一次真实回车应立即生效。
export function isImeKey(event: KeyboardEvent) {
  return event.isComposing || event.keyCode === 229 || imeComposing(event.target)
}
