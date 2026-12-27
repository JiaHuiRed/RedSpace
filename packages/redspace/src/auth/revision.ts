// A login or logout changes the owner of subsequent requests. Rotating the
// token of the current login does not. Never use a credential as an event ID.
let writes = 0
let logins = 0

export function loginVersion() {
  return logins
}


export function authVersion() {
  return writes
}

const revisions = new Map<string, number>()
const listeners = new Set<(providerID: string) => void>()

export function authRevision(providerID: string) {
  return revisions.get(providerID) ?? 0
}

export function advanceAuth(providerID: string, rotation = false) {
  writes++
  if (rotation) return
  logins++
  revisions.set(providerID, authRevision(providerID) + 1)
  for (const listener of listeners) listener(providerID)
}

export function onAuthChange(listener: (providerID: string) => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
