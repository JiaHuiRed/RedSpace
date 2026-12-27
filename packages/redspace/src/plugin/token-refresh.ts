import * as Log from "@redcode-ai/core/util/log"
import type { Auth, OAuth } from "@redcode-ai/sdk/v2"
import type { PluginInput } from "@redcode-ai/plugin"
import { authRevision } from "../auth/revision"
import type { WriteCondition } from "../auth"

const log = Log.create({ service: "plugin.token-refresh" })

export type SaveRefresh = (id: string, next: OAuth, condition: WriteCondition) => Promise<void>

function sameLogin(a: OAuth, b: Auth | undefined) {
  return b?.type === "oauth" && a.refresh === b.refresh && a.access === b.access &&
    a.accountId === b.accountId && a.enterpriseUrl === b.enterpriseUrl
}

export function tokenRefresher(
  id: string,
  input: PluginInput,
  save: SaveRefresh | undefined,
  exchange: (previous: OAuth) => Promise<OAuth>,
) {
  type Pending = { previous: OAuth; revision: number; result: Promise<OAuth> }
  const pending = new Set<Pending>()
  return async (read: () => Promise<Auth>, previous: OAuth, revision: number) => {
    for (const flight of pending) {
      if (flight.revision === revision && sameLogin(flight.previous, previous)) return flight.result
    }
    // Some loaders return a mutable object. Snapshot the exact login before yielding.
    const expected = { ...previous }
    const current = (stored: Auth | undefined) => revision === authRevision(id) && sameLogin(expected, stored)
    const result = exchange(expected).then(async (next) => {
      if (save) {
        await save(id, next, { current, rotation: true })
      } else {
        // Standalone plugin hosts lack the core's conditional write.
        if (!current(await read())) throw new Error("Authentication changed during refresh")
        await input.client.auth.set({ path: { id }, body: next, throwOnError: true }).catch((error) => {
          if (id !== "xai") throw error
          log.warn("Could not persist the rotated xAI token in the plugin host")
          // xAI rotation already consumed the old token. The current request
          // can use its in-memory result if this standalone login is unchanged.
        })
      }
      if (revision !== authRevision(id)) throw new Error("Authentication changed during refresh")
      return next
    })
    const flight = { previous: expected, revision, result }
    pending.add(flight)
    try {
      return await result
    } finally {
      pending.delete(flight)
    }
  }
}
