import type { Agent as ACPAgent } from "@agentclientprotocol/sdk"
import { expect, test } from "bun:test"
import { ACP } from "../../src/acp/agent"

// The SDK router also looks up optional methods at runtime.
const methods = [
  "initialize",
  "newSession",
  "prompt",
  "cancel",
  "loadSession",
  "setSessionMode",
  "authenticate",
  "listSessions",
  "resumeSession",
  "closeSession",
  "unstable_forkSession",
  "unstable_setSessionModel",
] as const satisfies readonly (keyof ACPAgent)[]

test("ACP.Agent exposes the methods used by the SDK router", () => {
  for (const method of methods) expect(typeof ACP.Agent.prototype[method], method).toBe("function")
})
