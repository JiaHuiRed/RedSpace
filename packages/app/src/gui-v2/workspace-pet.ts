import type { DesktopPetBridge } from "@redcode-ai/ui/desktop-pet"
import type { PetSnapshot } from "@redcode-ai/ui/pet-state"
import { createContext, createSignal, type Accessor } from "solid-js"
import { createBabyController } from "@/pet/baby-controller"
import { pathKey } from "@/utils/path-key"
import type { WorkspaceEventSource } from "./session-event-source"

type ReaderSnapshot = PetSnapshot & { sessionID: string; directory: string }

export const WorkspacePetContext = createContext<ReturnType<typeof createWorkspacePet>>()

// The settings island owns the pet for the lifetime of the window. Borrow the reader's
// existing status and requests on startup/reconnect, without another SDK query or stream.
export function createWorkspacePet(
  bridge: DesktopPetBridge,
  events: Accessor<WorkspaceEventSource | undefined>,
  sessionID: Accessor<string | undefined>,
) {
  const [reader, setReader] = createSignal<Accessor<ReaderSnapshot>>()
  return {
    bridge,
    baby: bridge.baby && createBabyController(bridge.baby),
    events,
    sessionID,
    bind(read: Accessor<ReaderSnapshot>) {
      setReader(() => read)
      return () => setReader((current) => (current === read ? undefined : current))
    },
    snapshot(directory?: string) {
      const current = reader()?.()
      if (!current || !directory || current.sessionID !== sessionID()) return
      if (pathKey(current.directory) === pathKey(directory)) return current
    },
  }
}
