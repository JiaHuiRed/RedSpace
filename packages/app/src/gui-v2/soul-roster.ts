import type { OpencodeClient, SoulListResponse } from "@redcode-ai/sdk/v2/client"
import { createSignal } from "solid-js"

export type SoulRosterClient = Pick<OpencodeClient, "soul" | "companion">

// Pickers can be rebuilt on every draft switch. Keep only connection-wide
// metadata here, never which Soul a draft or a session picked.
const RECHECK_AFTER_MS = 60_000

function cachedList<T>(fetch: () => Promise<T>) {
  let value: T | undefined
  let checkedAt = 0
  let pending: Promise<T> | undefined
  const fresh = () => value !== undefined && Date.now() - checkedAt < RECHECK_AFTER_MS
  return {
    peek: () => value,
    fresh,
    read(): Promise<T> {
      if (fresh()) return Promise.resolve(value!)
      if (pending) return pending
      const request = Promise.resolve().then(fetch).then((data) => {
        if (pending === request) {
          value = data
          checkedAt = Date.now()
        }
        return data
      }).finally(() => {
        if (pending === request) pending = undefined
      })
      pending = request
      return request
    },
    invalidate() {
      value = undefined
      pending = undefined
    },
  }
}

function createRoster(client: SoulRosterClient) {
  const [revision, setRevision] = createSignal(0)
  const souls = cachedList(async (): Promise<SoulListResponse> => {
    const { data } = await client.soul.list({ throwOnError: true })
    if (!Array.isArray(data)) throw new Error("Missing Soul list")
    return data
  })
  const companions = cachedList(async (): Promise<ReadonlySet<string>> => {
    const { data } = await client.companion.list({ throwOnError: true })
    if (!Array.isArray(data)) throw new Error("Missing companion list")
    return new Set(data.map((profile) => profile.soulID))
  })
  return {
    souls,
    companions,
    revision,
    invalidate() {
      souls.invalidate()
      companions.invalidate()
      setRevision((value) => value + 1)
    },
  }
}

// The SDK client is owned by the connection, including its credentials.
// A new connection must never inherit the old one's roster.
const rosters = new WeakMap<SoulRosterClient, ReturnType<typeof createRoster>>()

export function soulRoster(client: SoulRosterClient) {
  let roster = rosters.get(client)
  if (!roster) {
    roster = createRoster(client)
    rosters.set(client, roster)
  }
  return roster
}
