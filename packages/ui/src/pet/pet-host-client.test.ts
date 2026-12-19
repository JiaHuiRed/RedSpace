import { expect, test } from "bun:test"
import { createPetHostClient } from "./pet-host-client"
import { PET_HOST_FILE } from "./pet-host-files"
import { resolvePetBehavior } from "./pet-lines"

function pause() {
  let resume!: () => void
  const wait = new Promise<void>((resolve) => { resume = resolve })
  return { wait, resume }
}

// Hold one response while the owner changes. Other calls use the real client and protocol.
function host(block: string, status = 200) {
  const entered = pause()
  const gate = pause()
  const calls: string[] = []
  const outfits: string[] = []
  let registered = false
  let stream: AbortSignal | undefined
  const client = createPetHostClient({
    kind: "tui",
    log: () => {},
    readJson: (name) => name === PET_HOST_FILE
      ? { protocol: 1, pid: 1, port: 1234, token: "local", version: "test", startedAt: 1 }
      : undefined,
    fetchImpl: (async (url: string, options: RequestInit) => {
      const action = new URL(url).pathname.split("/").at(-1)!
      const hold = action === block && !calls.includes(action)
      calls.push(action)
      if (hold) {
        entered.resume()
        await gate.wait
      }
      if (action === "register") registered = true
      if (action === "release") registered = false
      if (action === "events") {
        stream = options.signal!
        return new Response(new ReadableStream({
          start(controller) { stream!.addEventListener("abort", () => controller.close()) },
        }))
      }
      if (action === "update" && !hold) outfits.push(JSON.parse(String(options.body)).snapshot.outfit)
      return new Response("", { status: hold ? status : 200 })
    }) as typeof fetch,
  })
  const push = (outfit: string) => client.push({ kind: "idle", outfit, behavior: resolvePetBehavior() })
  return { client, push, calls, outfits, registered: () => registered, stream: () => stream, entered: entered.wait, resume: gate.resume }
}

test("closing a project host during registration cannot reactivate it or leave an orphan source", async () => {
  const h = host("register")
  h.client.activate()
  const send = h.push("A")
  await h.entered
  h.client.dispose()
  h.resume()
  expect(await send).toBe(false)
  expect(h.registered()).toBe(false)
  expect(h.calls).not.toContain("events")
  expect(h.calls).not.toContain("activate")
  expect(h.calls).not.toContain("update")
})

test("an activation delayed past a GUI takeover is not replayed, and only the new snapshot survives", async () => {
  const h = host("activate")
  h.client.activate()
  const first = h.push("A")
  await h.entered
  await h.push("B")
  h.resume()
  await first
  expect(h.calls.filter((call) => call === "activate")).toHaveLength(1)
  expect(h.outfits).toEqual(["B"])
  h.client.dispose()
  expect(h.stream()?.aborted).toBe(true)
})

test("a stale response cannot tear down a newer project's stream", async () => {
  const h = host("update", 409)
  const first = h.push("A")
  await h.entered
  expect(await h.push("B")).toBe(true)
  h.resume()
  expect(await first).toBe(false)
  expect(h.stream()?.aborted).toBe(false)
  expect(await h.push("C")).toBe(true)
  expect(h.calls.filter((call) => call === "register")).toHaveLength(1)
  h.client.dispose()
})

test("a GUI focus and disabled snapshot do not launch a pet host, enabling still does", async () => {
  const launches: string[][] = []
  const client = createPetHostClient({
    kind: "gui",
    log: () => {},
    readJson: (name) => name === PET_HOST_FILE
      ? undefined
      : { protocol: 1, version: "test", command: ["RedSpace.exe", "--pet-host"] },
    sleep: async () => {},
    spawnHost: (command) => launches.push(command),
  })
  client.activate()
  await client.push(null)
  client.activate()
  expect(launches).toEqual([])
  await client.push({ kind: "idle", outfit: "default", behavior: resolvePetBehavior() })
  expect(launches).toEqual([["RedSpace.exe", "--pet-host"]])
  client.dispose()
})
