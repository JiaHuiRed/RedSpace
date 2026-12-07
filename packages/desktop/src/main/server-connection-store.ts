// Shared V1/V2 desktop record. List writes must preserve the workspace
// metadata in the same key; read/merge/write stays in one main-process turn.
export const SERVER_STORE = "RedCode.global.dat"
export const SERVER_STORE_KEY = "server"

export function replaceServerConnectionList(stored: unknown, encodedList: string): string {
  if (typeof encodedList !== "string" || Buffer.byteLength(encodedList) > 1024 * 1024) {
    throw new Error("Invalid server connection list")
  }
  const list: unknown = JSON.parse(encodedList)
  if (!Array.isArray(list)) throw new Error("Invalid server connection list")

  const record: unknown = typeof stored === "string" ? JSON.parse(stored) : stored
  // Earlier builds also accepted the bare list. A corrupt or unexpected
  // record isn't evidence of an empty profile, so refuse to overwrite it.
  if (record == null || Array.isArray(record)) return JSON.stringify({ list })
  if (typeof record !== "object") throw new Error("Invalid desktop server store")
  return JSON.stringify({ ...record, list })
}
