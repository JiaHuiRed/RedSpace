import { randomUUID } from "node:crypto"

const DURATION = 5 * 60_000
const MAX_SEEN = 128
type Scope = { directory: string; initialSessionID?: string; relayOnly?: boolean; sourceApproval?: boolean }
type Sidecar = { url: string; username: string; password: string }
type Card = { requestID: string; ticket: string; path: string; line: number; lines: number; expiresAt: number }
type Offer = Card & { id: string }
type Lease = {
  device: string
  created: number
  expiresAt: number
  abort: AbortController
  seen: Set<string>
  offer?: Offer
  busy?: boolean
  poll?: Promise<Offer | undefined>
  polled?: number
}

export function createMobileApprovals(scope: Scope, sidecar: Sidecar, now = Date.now) {
  const eligible = scope.relayOnly === true && !!scope.initialSessionID && scope.sourceApproval === true
  let lease: Lease | undefined
  let expiry: ReturnType<typeof setTimeout> | undefined
  function clear(device?: string) {
    if (!lease || (device && lease.device !== device)) return
    const old = lease
    lease = undefined
    clearTimeout(expiry)
    old.abort.abort()
  }
  function own(device?: string) {
    if (lease && (now() < lease.created || now() >= lease.expiresAt)) clear()
    return lease && (!device || lease.device === device) ? lease : undefined
  }
  async function request(kind: "pending" | "reply", current: Lease, input?: object): Promise<unknown> {
    const url = new URL("/permission/mobile/" + kind, sidecar.url)
    url.searchParams.set("directory", scope.directory)
    if (kind === "pending") url.searchParams.set("sessionID", scope.initialSessionID!)
    try {
      const response = await fetch(url, {
        method: input ? "POST" : "GET",
        redirect: "error",
        headers: {
          authorization: "Basic " + Buffer.from(sidecar.username + ":" + sidecar.password).toString("base64"),
          ...(input && { "content-type": "application/json" }),
        },
        body: input && JSON.stringify(input),
        signal: AbortSignal.any([current.abort.signal, AbortSignal.timeout(3_000)]),
      })
      if (!response.ok || !response.body) {
        await response.body?.cancel()
        return
      }
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let bytes = 0
      let data = ""
      try {
        while (true) {
          const part = await reader.read()
          if (part.done) break
          bytes += part.value.byteLength
          if (bytes > 65_536) {
            await reader.cancel()
            return
          }
          data += decoder.decode(part.value, { stream: true })
        }
        return JSON.parse(data + decoder.decode())
      } finally {
        reader.releaseLock()
      }
    } catch {
      return undefined
    }
  }
  function decode(value: unknown): Card | undefined {
    if (!value || typeof value !== "object") return
    const card = value as Partial<Card>
    if (
      typeof card.requestID !== "string" ||
      card.requestID.length > 128 ||
      typeof card.ticket !== "string" ||
      !/^[0-9a-f-]{36}$/.test(card.ticket) ||
      typeof card.path !== "string" ||
      !card.path ||
      card.path.length > 512 ||
      /[\p{Cc}\p{Cf}]/u.test(card.path) ||
      !Number.isSafeInteger(card.line) ||
      card.line! < 1 ||
      !Number.isSafeInteger(card.lines) ||
      card.lines! < 1 ||
      card.lines! > 200 ||
      !Number.isSafeInteger(card.expiresAt) ||
      card.expiresAt! <= now()
    )
      return
    return card as Card
  }
  async function poll(current: Lease) {
    if (current.busy) return
    if (current.poll) return current.poll
    if (current.polled !== undefined && now() - current.polled < 1_000) return current.offer
    current.polled = now()
    current.poll = (async () => {
      const rows = await request("pending", current)
      if (own(current.device) !== current || current.busy) return
      const next = Array.isArray(rows) && rows.length === 1 ? decode(rows[0]) : undefined
      const old = current.offer
      current.offer =
        next && !current.seen.has(next.requestID)
          ? {
              ...next,
              id: old && old.ticket === next.ticket && old.requestID === next.requestID ? old.id : randomUUID(),
            }
          : undefined
      return current.offer
    })().finally(() => {
      current.poll = undefined
    })
    return current.poll
  }
  return {
    eligible,
    enable(device: string) {
      if (!eligible) return
      clear()
      const created = now()
      lease = { device, created, expiresAt: created + DURATION, abort: new AbortController(), seen: new Set() }
      expiry = setTimeout(() => clear(device), DURATION)
      expiry.unref()
      return this.status()
    },
    clear,
    status() {
      const current = own()
      return current && { deviceID: current.device, expiresAt: current.expiresAt, sessionID: scope.initialSessionID! }
    },
    async peek(device: string) {
      const current = own(device)
      if (!current) return { active: false }
      const offer = await poll(current)
      if (own(device) !== current) return { active: false }
      const expiresAt = Math.min(offer?.expiresAt ?? current.expiresAt, current.expiresAt)
      return {
        active: true,
        expiresAt: current.expiresAt,
        request:
          offer && expiresAt > now()
            ? {
                id: offer.id,
                path: offer.path,
                line: offer.line,
                lines: offer.lines,
                expiresAt,
                directory: scope.directory,
                sessionID: scope.initialSessionID,
              }
            : null,
      }
    },
    async reply(device: string, id: string, decision: "once" | "reject") {
      const current = own(device)
      const offer = current?.offer
      if (
        !current ||
        !offer ||
        current.busy ||
        offer.id !== id ||
        current.seen.has(offer.requestID) ||
        now() >= offer.expiresAt ||
        current.seen.size >= MAX_SEEN
      )
        return false
      current.busy = true
      current.seen.add(offer.requestID)
      current.offer = undefined
      try {
        const expiresAt = Math.min(current.expiresAt, offer.expiresAt)
        if (own(device) !== current || expiresAt <= now()) return false
        // The sidecar validates the current pending ticket, file, policy and
        // deadline atomically. A dispatched request is never replayed.
        return (
          (await request("reply", current, {
            requestID: offer.requestID,
            ticket: offer.ticket,
            sessionID: scope.initialSessionID,
            expiresAt,
            decision,
          })) === true
        )
      } finally {
        current.busy = false
        current.polled = undefined
      }
    },
  }
}
