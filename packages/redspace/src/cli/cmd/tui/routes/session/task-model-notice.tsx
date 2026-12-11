import type { ColorInput } from "@opentui/core"
import type { Message, Part } from "@redcode-ai/sdk/v2"
import { isRecord } from "@/util/record"
import { createMemo, Show } from "solid-js"

export function TaskModelNotice(props: {
  messages: readonly Pick<Message, "id" | "role">[]
  parts: Record<string, Part[]>
  color: ColorInput
}) {
  const model = createMemo(() => {
    for (let i = props.messages.length - 1; i >= 0; i--) {
      const message = props.messages[i]
      const parts = props.parts[message.id] ?? []
      for (let j = parts.length - 1; j >= 0; j--) {
        const part = parts[j]
        const meta =
          part.type === "tool" && part.tool === "task" && part.state.status === "completed"
            ? part.state.metadata
            : part.type === "text" && part.synthetic
              ? part.metadata
              : undefined
        if (meta?.modelFallback !== "quota_exhausted") continue
        const actual = meta.model
        if (isRecord(actual) && typeof actual.providerID === "string" && typeof actual.modelID === "string") {
          return `${actual.providerID}/${actual.modelID}`
        }
      }
      // Background result receipts can arrive between the user's turns.
      if (message.role === "user" && parts.some((part) => part.type !== "text" || !part.synthetic)) break
    }
  })
  return <Show when={model()}>{(name) => <text fg={props.color}>子代理已切到 {name()}</text>}</Show>
}
