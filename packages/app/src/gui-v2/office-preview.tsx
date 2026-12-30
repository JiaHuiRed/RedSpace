import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createMemo, Show } from "solid-js"
import { newPlay, OfficeLounge, type Play } from "./office-lounge"

// Keep a book while the dialog is closed, never across clients or in chat/draft storage.
const plays = new WeakMap<OpencodeClient, Play>()

export default function OfficePreview(props: { client?: OpencodeClient; companionName?: string; onClose: () => void }) {
  const current = createMemo(() => {
    const client = props.client
    const play = (client && plays.get(client)) ?? newPlay()
    if (client) plays.set(client, play)
    return { client, play }
  })
  return (
    <Show when={current()} keyed>
      {({ client, play }) => (
        <OfficeLounge
          name={props.companionName || "秋秋"}
          play={play}
          onClose={props.onClose}
          generate={
            client &&
            (async (prompt, signal) => {
              const result = await client.experimental.generate({ generatePayload: { prompt } }, { signal })
              return result.data?.text
            })
          }
        />
      )}
    </Show>
  )
}
