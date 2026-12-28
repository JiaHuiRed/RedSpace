import type { OpencodeClient, SoulListResponse } from "@redcode-ai/sdk/v2/client"
import { createEffect, createMemo, createSignal, onCleanup, type Accessor } from "solid-js"
import { soulRoster } from "./soul-roster"
import { assistantWorkspace, workspaceAssistant } from "./workspace-settings-profile"

export function createSoulAssistant(
  client: Accessor<OpencodeClient>,
  soulID: Accessor<string | undefined>,
  workspace: Accessor<{ serverKey: string; directory: string }>,
  readRoster: Accessor<boolean> = () => true,
) {
  const [boundSoul, setBoundSoul] = createSignal<SoulListResponse[number]>()
  createEffect(() => {
    const id = soulID()
    if (!id || !readRoster()) return setBoundSoul(undefined)
    const roster = soulRoster(client())
    roster.revision()
    setBoundSoul(roster.souls.peek()?.find((soul) => soul.id === id))
    let active = true
    onCleanup(() => {
      active = false
    })
    void roster.souls.read().then(
      (souls) => {
        if (active) setBoundSoul(souls.find((soul) => soul.id === id))
      },
      () => {
        // A missing roster must not prevent reading the transcript.
      },
    )
  })
  return createMemo(() => {
    const id = soulID()
    if (id) return workspaceAssistant(id, boundSoul())
    const { serverKey, directory } = workspace()
    return workspaceAssistant(undefined, undefined, assistantWorkspace(serverKey, directory))
  })
}
