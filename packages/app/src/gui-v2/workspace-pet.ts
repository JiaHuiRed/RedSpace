import type { DesktopPetBridge } from "@redcode-ai/ui/desktop-pet"
import type { PetSnapshot } from "@redcode-ai/ui/pet-state"
import { nightState } from "@redcode-ai/ui/token-baby"
import { createContext, createSignal, useContext, type Accessor } from "solid-js"
import { createBabyController } from "@/pet/baby-controller"
import { beanImage } from "@/pet/baby-sprite"
import { pathKey } from "@/utils/path-key"
import type { WorkspaceEventSource } from "./session-event-source"

type ReaderSnapshot = PetSnapshot & { sessionID: string; directory: string }

export const WorkspacePetContext = createContext<ReturnType<typeof createWorkspacePet>>()
export const ReaderActivityContext = createContext<ReturnType<typeof createReaderActivity>>()

// Guests in the island and the cottage borrow the desktop record. A visit never
// adopts or feeds a pet. Keep the egg until the local record actually hatches.
export function useCompanionGuests() {
  const baby = useContext(WorkspacePetContext)?.baby
  const solo = () => !!baby && (!baby.view.ready || !!baby.view.error || !!baby.view.record?.paused || !!baby.view.record?.detached)
  const egg = () => {
    const record = baby?.view.record
    if (!solo() && record && !record.born) return beanImage(record.warmth, 0)
  }
  const night = () => {
    const record = baby?.view.record
    if (record && !solo()) return nightState(record)
  }
  return { solo, egg, night, baby }
}

// In the reader the project list is lazy. The island and the desktop pet can
// both follow the current turn without loading that list or opening a stream.
export function createReaderActivity(sessionID: Accessor<string | undefined>) {
  const [reader, setReader] = createSignal<Accessor<ReaderSnapshot>>()
  function current() {
    const row = reader()?.()
    if (row?.sessionID === sessionID()) return row
  }
  return {
    current,
    sessionID,
    bind(read: Accessor<ReaderSnapshot>) {
      setReader(() => read)
      return () => setReader((current) => (current === read ? undefined : current))
    },
    snapshot(directory?: string) {
      const row = current()
      if (row && directory && pathKey(row.directory) === pathKey(directory)) return row
    },
  }
}

export function createWorkspacePet(
  bridge: DesktopPetBridge,
  events: Accessor<WorkspaceEventSource | undefined>,
  sessionID: Accessor<string | undefined>,
) {
  return {
    ...createReaderActivity(sessionID),
    bridge,
    baby: bridge.baby && createBabyController(bridge.baby),
    events,
  }
}
