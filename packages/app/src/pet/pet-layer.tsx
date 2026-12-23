import { Show, createEffect, createMemo, on, onCleanup } from "solid-js"
import { createStore, produce, reconcile } from "solid-js/store"
import type { BabyDisplay } from "@redcode-ai/ui/token-baby"
import { useSettings } from "@/context/settings"
import type { WorkspaceEventSource } from "@/gui-v2/session-event-source"
import { pathKey } from "@/utils/path-key"
import type { DesktopPetBridge } from "@redcode-ai/ui/desktop-pet"
import {
  applyDirectoryPetEvent,
  createPetState,
  outfitFor,
  resolvePet,
  resolveSessionPet,
  type PetSnapshot,
} from "@redcode-ai/ui/pet-state"
import { PetView } from "./pet-view"

export type { DesktopPetBridge, DesktopPetLayout, DesktopPetSnapshot } from "@redcode-ai/ui/desktop-pet"
export { PetView } from "./pet-view"

export function PetLayer(props: {
  baby?: BabyDisplay
  bridge: DesktopPetBridge
  events?: WorkspaceEventSource
  sessionID?: string
  directory?: string
  snapshot?: PetSnapshot
}) {
  const settings = useSettings()
  const enabled = () => settings.ready() && settings.general.petEnabled()
  const [state, setState] = createStore(createPetState())
  const [view, setView] = createStore({ now: Date.now(), inline: false })

  // Reuse the shell's transport. A missed reply during a disconnect must not leave
  // an old permission prompt visible forever. The reader refreshes its own snapshot.
  createEffect(() => {
    if (!enabled()) return
    const source = props.events
    if (!source) return
    const reset = () => setState(reconcile(createPetState()))
    const off = source.listenGlobal(
      (event, directory) => {
        if (!directory || directory === "global") return
        setState(produce((draft) => applyDirectoryPetEvent(draft, event, pathKey(directory), Date.now())))
      },
      () => {},
      reset,
    )
    onCleanup(() => {
      off()
      reset()
    })
  })

  createEffect(() => {
    if (!enabled()) return
    setView("now", Date.now())
    const timer = setInterval(() => setView("now", Date.now()), 1_000)
    onCleanup(() => clearInterval(timer))
  })

  const display = createMemo(() => {
    const sessionID = props.sessionID
    if (!sessionID) return resolvePet(state, view.now)
    const directory = props.directory
    return resolveSessionPet(state, view.now, sessionID, props.snapshot, directory ? pathKey(directory) : undefined)
  })
  const kind = createMemo(() => display().kind)
  const outfit = createMemo(() => outfitFor(state, display().sessionID))
  const scope = createMemo(() => `${props.directory ?? ""}\0${props.sessionID ?? ""}`)
  const inlinePosition = {
    get: () => settings.general.petPosition(),
    set: (position: { x: number; y: number } | undefined) => settings.general.setPetPosition(position),
  }

  // Only explicit activation can take over from the TUI or reopen a manually
  // closed pet. Ordinary activity and expiry ticks only change the snapshot.
  createEffect(
    on(
      () => (enabled() ? scope() : undefined),
      (key) => {
        if (key !== undefined) props.bridge.activate()
      },
    ),
  )

  let publishToken = 0
  createEffect(() => {
    if (!settings.ready()) return
    const snapshot = settings.general.petEnabled()
      ? { kind: kind(), outfit: outfit(), behavior: settings.general.petBehavior() }
      : null
    const token = ++publishToken
    // Wait for an explicit failure before showing the inline fallback, including
    // on cold launch. A late failure cannot undo a newer snapshot or a close.
    void props.bridge
      .update(snapshot)
      .catch(() => false)
      .then((shown) => {
        if (token === publishToken) setView("inline", !!snapshot && !shown)
      })
  })

  onCleanup(
    props.bridge.onClosed(() => {
      publishToken++
      setView("inline", false)
    }),
  )

  onCleanup(() => {
    publishToken++
    void props.bridge.update(null).catch((error) => console.warn("Could not release desktop pet", error))
  })

  return (
    <Show when={enabled() && view.inline}>
      <PetView
        display={display()}
        baby={props.baby}
        outfit={outfit()}
        behavior={settings.general.petBehavior()}
        scope={scope()}
        onClose={() => settings.general.setPetEnabled(false)}
        inlinePosition={inlinePosition}
      />
    </Show>
  )
}
