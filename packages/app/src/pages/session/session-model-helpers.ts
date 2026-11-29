import type { UserMessage } from "@redcode-ai/sdk/v2"

type Local = {
  session: {
    restore(msg: UserMessage): void
  }
}

export const syncSessionModel = (local: Local, msg: UserMessage) => {
  local.session.restore(msg)
}
