import { Effect } from "effect"
import { MessageID, SessionID } from "@/session/schema"
import type { Tool } from "@/tool/tool"

export function toolContext(overrides: Partial<Tool.Context> = {}): Tool.Context {
  return {
    sessionID: SessionID.make("ses_test"),
    messageID: MessageID.make("msg_test"),
    agent: "build",
    abort: AbortSignal.any([]),
    messages: [],
    metadata: () => Effect.void,
    ask: () => Effect.void,
    ...overrides,
  }
}
