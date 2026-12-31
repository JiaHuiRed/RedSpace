import { Context } from "effect"
import type { SessionID } from "./schema"

// Local to a running fiber and the callbacks it forks. No token is persisted
// in user messages, which can be reclaimed after a cancellation or restart.
export type RunOwner = {
  sessionID: SessionID
  current: () => boolean
  // A steer can change the parent message without starting a new turn.
  turnParents?: Set<string>
}
export const RunOwner = Context.Reference<RunOwner | undefined>("redspace/RunOwner", { defaultValue: () => undefined })

export function expired(owner: RunOwner | undefined, sessionID: SessionID) {
  return owner?.sessionID === sessionID && !owner.current()
}
