import { isImeKey } from "@redcode-ai/ui/hooks"
import "./integer-field.css"

function integer(input: HTMLInputElement) {
  const raw = input.value.trim()
  const n = Number(raw)
  return /^[0-9]+$/.test(raw) && Number.isSafeInteger(n) ? n : NaN
}

// Page jumps commit once. Ranges validate while typing, including a temporarily
// empty field. A wheel gesture over either field belongs to the conversation.
export function IntegerField(props: {
  label: string
  value: number
  min: number
  max?: number
  live?: boolean
  onValue: (value: number) => void
}) {
  const display = () => (Number.isSafeInteger(props.value) ? String(props.value) : "")
  const max = () => props.max ?? Number.MAX_SAFE_INTEGER
  function commit(input: HTMLInputElement) {
    const n = integer(input)
    if (n >= props.min && n <= max() && n !== props.value) props.onValue(n)
    input.value = display()
  }
  return (
    <input
      class="gui-v2-integer-field"
      type="text"
      inputMode="numeric"
      autocomplete="off"
      spellcheck={false}
      aria-label={props.label}
      aria-keyshortcuts="ArrowUp ArrowDown"
      value={display()}
      onFocus={(event) => event.currentTarget.select()}
      onInput={(event) => {
        if (props.live && !event.isComposing) props.onValue(integer(event.currentTarget))
      }}
      onChange={(event) => commit(event.currentTarget)}
      onKeyDown={(event) => {
        if (isImeKey(event) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        const input = event.currentTarget
        const step = event.key === "ArrowUp" ? 1 : event.key === "ArrowDown" ? -1 : 0
        if (step) {
          event.preventDefault()
          event.stopPropagation()
          const n = integer(input)
          props.onValue(Number.isNaN(n) ? props.min : Math.max(props.min, Math.min(max(), n + step)))
          input.value = display()
          input.select()
          return
        }
        if (event.key !== "Enter" && event.key !== "Escape") return
        event.preventDefault()
        event.stopPropagation()
        if (event.key === "Enter") commit(input)
        else input.value = display()
        input.blur()
      }}
    />
  )
}
