import type { ColorInput } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createEffect, createMemo, createSignal, For, onCleanup } from "solid-js"

export type SpinnerColor = (frame: number, char: number, frames: number, chars: number) => ColorInput

// Use the renderer's clock and standard text node. The former extension's private
// paint implementation and fixed OpenTUI peers can't follow the native scene API.
export function TerminalSpinner(props: {
  frames: readonly string[]
  interval: number
  color: ColorInput | SpinnerColor
}) {
  const { clock } = useRenderer()
  const [frame, setFrame] = createSignal(0)
  const index = () => frame() % Math.max(1, props.frames.length)
  const cells = createMemo(() => Array.from(props.frames[index()] ?? ""))
  createEffect(() => {
    if (props.frames.length < 2) return
    const timer = clock.setInterval(() => setFrame((value) => value + 1), props.interval)
    onCleanup(() => clock.clearInterval(timer))
  })
  return (
    <text flexShrink={0} wrapMode="none" selectable={false}>
      <For each={cells()}>
        {(cell, position) => (
          <span
            style={{
              fg:
                typeof props.color === "function"
                  ? props.color(index(), position(), props.frames.length, cells().length)
                  : props.color,
            }}
          >
            {cell}
          </span>
        )}
      </For>
    </text>
  )
}
