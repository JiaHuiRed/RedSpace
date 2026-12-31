import type { OpencodeClient, SessionOutlineResponse } from "@redcode-ai/sdk/v2/client"
import { createEffect, createSignal, For, onCleanup, Show } from "solid-js"
import { Virtualizer } from "virtua/solid"
import { guiV2Locale } from "./strings"
import "./session-turn-rail.css"

const copy = {
  en: { label: "User messages", turn: "Turn", missing: "This message is no longer available." },
  zh: { label: "用户消息定位", turn: "轮次", missing: "这条消息已无法定位。" },
}[guiV2Locale]

export function SessionTurnRail(props: {
  client: OpencodeClient
  directory: string
  sessionID: string
  visible: boolean
  revision: string
  registerNavigation?: (navigate: (current: string, step: number) => Promise<void>) => void
  onJump: (messageID: string) => Promise<boolean | undefined>
}) {
  const [entries, setEntries] = createSignal<SessionOutlineResponse["entries"]>([])
  const [active, setActive] = createSignal<string>()
  const [jumping, setJumping] = createSignal<string>()
  const [failed, setFailed] = createSignal(false)
  let loaded: { client: OpencodeClient; directory: string; sessionID: string; revision: string } | undefined
  let navigation = 0

  createEffect(() => {
    // Hiding cancels the in-flight read. Only a completed revision can be reused on return.
    if (!props.visible) return
    const { client, directory, sessionID, revision } = props
    if (loaded?.client === client && loaded.directory === directory && loaded.sessionID === sessionID && loaded.revision === revision) return
    const request = new AbortController()
    onCleanup(() => request.abort())
    void (async () => {
      try {
        const { data } = await client.session.outline({ directory, sessionID }, { signal: request.signal, throwOnError: true })
        if (request.signal.aborted || data.sessionID !== sessionID) return
        loaded = { client, directory, sessionID, revision }
        setEntries(data.entries)
      } catch {
        // Keep the current outline on a transient failure; the transcript still works without it.
      }
    })()
  })

  let lookup: AbortController | undefined
  props.registerNavigation?.(async (current, step) => {
    lookup?.abort()
    const { client, directory, sessionID, revision } = props
    if (!loaded || loaded.client !== client || loaded.directory !== directory || loaded.sessionID !== sessionID || loaded.revision !== revision) {
      const request = lookup = new AbortController()
      try {
        const { data } = await client.session.outline({ directory, sessionID }, { signal: request.signal, throwOnError: true })
        if (request.signal.aborted || data.sessionID !== sessionID || revision !== props.revision || directory !== props.directory || sessionID !== props.sessionID) return
        loaded = { client, directory, sessionID, revision }
        setEntries(data.entries)
      } catch {
        if (!request.signal.aborted) setFailed(true)
        return
      }
    }
    const i = entries().findIndex((item) => item.messageID === current)
    const next = entries()[i + step]
    if (i >= 0 && next) await jump(next.messageID)
  })
  onCleanup(() => {
    lookup?.abort()
    navigation++
  })

  async function jump(messageID: string) {
    const request = ++navigation
    setFailed(false)
    setJumping(messageID)
    const found = await props.onJump(messageID)
    if (request !== navigation) return
    setJumping(undefined)
    if (found) setActive(messageID)
    else if (found === false) setFailed(true)
  }

  function marker(entry: SessionOutlineResponse["entries"][number]) {
    const preview = entry.prompt.replace(/\s+/g, " ").trim() || `${copy.turn} ${entry.turn}`
    return (
      <button
        type="button"
        data-message-id={entry.messageID}
        aria-label={preview}
        aria-current={active() === entry.messageID ? "true" : undefined}
        aria-busy={jumping() === entry.messageID}
        onClick={() => void jump(entry.messageID)}
      >
        <span class="session-turn-rail-preview" aria-hidden="true">{preview}</span>
        <span class="session-turn-rail-tick" aria-hidden="true" />
      </button>
    )
  }

  return (
    <Show when={entries().length > 1}>
      <nav data-component="session-turn-rail" aria-label={copy.label} hidden={!props.visible}>
        <div class="session-turn-rail-list">
          {entries().length <= 32 ? (
            <For each={entries()}>{marker}</For>
          ) : (
            <Virtualizer data={entries()} itemSize={24}>{marker}</Virtualizer>
          )}
        </div>
        <Show when={failed()}>
          <p class="session-turn-rail-error" role="status">{copy.missing}</p>
        </Show>
      </nav>
    </Show>
  )
}
