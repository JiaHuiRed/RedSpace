import { describe, expect, test } from "bun:test"
import { QueryClient } from "@tanstack/solid-query"
import { createRoot } from "solid-js"
import { createStore, produce } from "solid-js/store"
import type { Message, OpencodeClient, Part, Session, SnapshotFileDiff } from "@redcode-ai/sdk/v2/client"
import { createSessionCacheLedger, dropSessionCaches } from "./global-sync/session-cache"
import { applyDirectoryEvent } from "./global-sync/event-reducer"
import { clearSessionPrefetch } from "./global-sync/session-prefetch"
import { clearMessageWindow, messageWindowLimit } from "./message-window"
import { createDirSyncContext } from "./directory-sync"
import { pathKey } from "@/utils/path-key"

const sessionID = "ses_cold"
const directory = "C:\\Work\\directory-sync-cold"

const message = (index: number): Message =>
  ({
    id: `msg_${String(index).padStart(3, "0")}`,
    sessionID,
    role: "user",
    time: { created: index },
    agent: "assistant",
    model: { providerID: "openai", modelID: "gpt" },
  }) as Message

type PageQuery = { limit: number; before?: string; after?: string }

const parts = (info: Message): Part[] => [
  {
    id: `prt_${info.id}`,
    sessionID: info.sessionID,
    messageID: info.id,
    type: "text",
    text: info.id,
  },
]

function createHarness(options: { failFirstSnapshot?: boolean; diffData?: SnapshotFileDiff[]; history?: number } = {}) {
  const session = {
    id: sessionID,
    directory,
    title: "Cold session",
    slug: "cold-session",
    projectID: "project",
    version: "1",
    time: { created: 1, updated: 1 },
  } as Session
  const [store, setStore] = createStore({
    status: "complete" as const,
    path: { directory, worktree: directory, config: "", state: "", home: "" },
    project: "project",
    session: [session],
    sessionTotal: 1,
    session_status: {},
    session_diff: {},
    message_trimmed: {} as Record<string, boolean | undefined>,
    todo: {},
    goal: {},
    permission: {},
    question: {},
    message: {} as Record<string, Message[] | undefined>,
    part: {} as Record<string, Part[] | undefined>,
    part_text_accum_delta: {} as Record<string, string | undefined>,
    limit: 10,
  })
  const ledger = createSessionCacheLedger(pathKey)
  const child = [store, setStore] as const
  const globalSync = {
    child: () => child,
    data: { project: [] },
    todo: { set() {} },
    sessionCache: {
      foreground: (dir: string, id: string) => ledger.foreground(dir, id),
      forget: (dir: string, id: string) => ledger.forget(dir, id),
      hasForeground: (dir: string, id: string) => ledger.hasForeground(dir, id),
      evict: (dir: string, ids: string[]) => {
        const target = pathKey(dir)
        if (target !== pathKey(directory)) return
        setStore(produce((state) => dropSessionCaches(state, ids)))
      },
    },
    queryOptions: { sessionOutline: () => ({ queryKey: ["outline"] }) },
  } as unknown as Parameters<typeof createDirSyncContext>[2]

  const afterCalls: number[] = []
  const messageLimits: number[] = []
  const pages: PageQuery[] = []
  const history =
    options.history === undefined
      ? undefined
      : Array.from({ length: options.history }, (_, index) => {
          const info = message(index)
          return { info, parts: parts(info) }
        })
  let nextPage: Promise<void> | undefined
  let messageCalls = 0
  let failSnapshot = options.failFirstSnapshot ?? false
  const client = {
    session: {
      changes: async ({ after }: { after: string }) => {
        afterCalls.push(Number(after))
        const cursor = after === "-1" ? 7 : Number(after)
        return { data: { latest: cursor, oldest: 0, cursor, changes: [], hasMore: false, reset: false } }
      },
      get: async () => ({ data: session }),
      messages: async (query: PageQuery) => {
        const { limit, before, after } = query
        messageCalls++
        messageLimits.push(limit)
        pages.push(query)
        const pending = nextPage
        nextPage = undefined
        await pending
        if (failSnapshot) {
          failSnapshot = false
          throw new Error("snapshot failed")
        }
        if (history) {
          const boundary = before ?? after
          const index = boundary ? history.findIndex((item) => item.info.id === boundary) : history.length
          const start = after ? index + 1 : Math.max(0, index - limit)
          const end = after ? Math.min(history.length, start + limit) : index
          const cursor = after ? end < history.length : start > 0
          return {
            data: history.slice(start, end),
            response: { headers: new Headers(cursor ? { "x-next-cursor": "more" } : undefined) },
          }
        }
        return {
          data: Array.from({ length: limit }, (_, index) => ({
            info: message(index),
            parts: [],
          })),
          response: { headers: new Headers() },
        }
      },
      message: async () => ({ data: { info: message(0), parts: [] } }),
      diff: async () => ({ data: options.diffData ?? [] }),
      todo: async () => ({ data: [] }),
      goal: async () => ({ data: undefined }),
    },
  } as unknown as OpencodeClient
  const queryClient = new QueryClient()

  let context!: ReturnType<typeof createDirSyncContext>
  const dispose = createRoot((dispose) => {
    context = createDirSyncContext(client, directory, globalSync, queryClient)
    return dispose
  })
  return {
    context,
    dispose() {
      clearMessageWindow(directory, sessionID)
      clearSessionPrefetch(directory, [sessionID])
      dispose()
      queryClient.clear()
    },
    store,
    setStore,
    afterCalls,
    messageCalls: () => messageCalls,
    messageLimits,
    pages,
    pausePage() {
      const pending = Promise.withResolvers<void>()
      nextPage = pending.promise
      return () => pending.resolve()
    },
    append(index: number) {
      const info = message(index)
      const next = parts(info)
      history?.push({ info, parts: next })
      for (const event of [
        { type: "message.updated", properties: { info } },
        { type: "message.part.updated", properties: { part: next[0] } },
      ]) {
        applyDirectoryEvent({ event, store, setStore, directory, push() {}, loadLsp() {} } as unknown as Parameters<
          typeof applyDirectoryEvent
        >[0])
      }
    },
  }
}

describe("directory sync cold journal initialization", () => {
  test("cold sync and first checkpoint share one head-before-snapshot initialization", async () => {
    const harness = createHarness()
    await harness.context.session.sync(sessionID)
    await harness.context.session.catchup(sessionID, () => true)

    expect(harness.afterCalls).toEqual([-1, 7])
    expect(harness.messageCalls()).toBe(1)
    expect(harness.messageLimits).toEqual([200])
    expect(harness.store.message[sessionID]).toHaveLength(100)
    harness.dispose()
  })

  test("concurrent cold sync calls join the same snapshot and checkpoint", async () => {
    const harness = createHarness()
    await Promise.all([harness.context.session.sync(sessionID), harness.context.session.sync(sessionID)])
    expect(harness.afterCalls).toEqual([-1])
    expect(harness.messageCalls()).toBe(1)
    harness.dispose()
  })

  test("a failed cold snapshot does not acknowledge and retries from the head", async () => {
    const harness = createHarness({ failFirstSnapshot: true })
    await expect(harness.context.session.sync(sessionID)).rejects.toThrow("snapshot failed")
    await harness.context.session.sync(sessionID)

    expect(harness.afterCalls).toEqual([-1, -1])
    expect(harness.messageCalls()).toBe(2)
    expect(harness.store.message[sessionID]).toHaveLength(100)
    harness.dispose()
  })

  test("warm catchup does not reload the full snapshot page", async () => {
    const harness = createHarness()
    await harness.context.session.sync(sessionID)
    await harness.context.session.catchup(sessionID, () => true)
    await harness.context.session.catchup(sessionID, () => true)

    expect(harness.messageCalls()).toBe(1)
    expect(harness.afterCalls).toEqual([-1, 7, 7])
    harness.dispose()
  })
})

describe("directory sync inactive history", () => {
  test("an inactive latest replacement can reload history trimmed from a complete response", async () => {
    const harness = createHarness({ history: 150 })
    await harness.context.session.sync(sessionID)
    await harness.context.session.history.loadLatest(sessionID)
    expect(harness.store.message[sessionID]).toHaveLength(100)
    expect(harness.context.session.history.more(sessionID)).toBe(true)

    const release = harness.context.session.history.hold(sessionID)
    await harness.context.session.history.loadMore(sessionID, 50)
    expect(harness.pages.at(-1)?.before).toBe("msg_050")
    expect(harness.store.message[sessionID]?.map((item) => item.id)).toEqual(
      Array.from({ length: 150 }, (_, index) => message(index).id),
    )
    expect(harness.context.session.history.more(sessionID)).toBe(false)
    await release()
    harness.dispose()
  })

  test("the last reader releases parts and old history remains reachable after live updates", async () => {
    const harness = createHarness({ history: 400 })
    const first = harness.context.session.history.hold(sessionID)
    const last = harness.context.session.history.hold(sessionID)
    await harness.context.session.sync(sessionID)
    harness.setStore("part_text_accum_delta", { prt_msg_000: "old", prt_msg_399: "retained" })
    expect(harness.store.message[sessionID]).toHaveLength(400)

    await first()
    expect(harness.store.message[sessionID]).toHaveLength(400)
    await last()
    expect(harness.store.message[sessionID]).toHaveLength(100)
    expect(harness.store.message[sessionID]?.[0].id).toBe("msg_300")
    expect(Object.keys(harness.store.part)).toHaveLength(100)
    expect(harness.store.part.msg_000).toBeUndefined()
    expect(harness.store.part_text_accum_delta.prt_msg_000).toBeUndefined()
    expect(harness.store.part_text_accum_delta.prt_msg_399).toBe("retained")
    expect(harness.context.session.history.more(sessionID)).toBe(true)
    expect(messageWindowLimit(directory, sessionID, 100)).toBe(100)

    harness.append(400)
    expect(harness.store.message[sessionID]).toHaveLength(100)
    expect(harness.store.message[sessionID]?.[0].id).toBe("msg_301")
    expect(Object.keys(harness.store.part)).toHaveLength(100)

    const release = harness.context.session.history.hold(sessionID)
    await harness.context.session.history.loadMore(sessionID, 400)
    expect(harness.pages.at(-1)?.before).toBe("msg_301")
    expect(harness.store.message[sessionID]?.map((item) => item.id)).toEqual(
      Array.from({ length: 400 }, (_, index) => message(index).id),
    )
    expect(harness.context.session.history.more(sessionID)).toBe(false)
    expect(harness.context.session.history.newer(sessionID)).toBe(true)
    await release()
    harness.dispose()
  })

  test("a page already in flight finishes before release and both window gaps can be read back", async () => {
    const harness = createHarness({ history: 600 })
    const release = harness.context.session.history.hold(sessionID)
    await harness.context.session.sync(sessionID)
    const resume = harness.pausePage()
    const loading = harness.context.session.history.loadMore(sessionID, 200)
    const released = release()
    expect(harness.store.message[sessionID]).toHaveLength(400)
    resume()
    await Promise.all([loading, released])

    expect(harness.store.message[sessionID]?.map((item) => item.id)).toEqual(
      Array.from({ length: 100 }, (_, index) => message(index + 300).id),
    )
    expect(Object.keys(harness.store.part)).toHaveLength(100)
    expect(harness.context.session.history.more(sessionID)).toBe(true)
    expect(harness.context.session.history.newer(sessionID)).toBe(true)

    const again = harness.context.session.history.hold(sessionID)
    await harness.context.session.history.loadMore(sessionID, 300)
    expect(harness.pages.at(-1)?.before).toBe("msg_300")
    expect(harness.store.message[sessionID]?.map((item) => item.id)).toEqual(
      Array.from({ length: 400 }, (_, index) => message(index).id),
    )
    await harness.context.session.history.loadNewer(sessionID, 200)
    expect(harness.pages.at(-1)?.after).toBe("msg_399")
    expect(harness.store.message[sessionID]?.map((item) => item.id)).toEqual(
      Array.from({ length: 400 }, (_, index) => message(index + 200).id),
    )
    expect(harness.context.session.history.newer(sessionID)).toBe(false)
    expect(harness.context.session.history.more(sessionID)).toBe(true)
    await again()
    harness.dispose()
  })
})

describe("directory sync session diff", () => {
  test("keeps file rows when the server omits patch (patch:false)", async () => {
    const harness = createHarness({
      // 服务端 patch:false 是解构省略 patch（Snapshot.FileDiff 里 patch optional）
      diffData: [
        { file: "src/a.ts", additions: 4, deletions: 1, status: "modified" },
        { file: "src/b.ts", additions: 2, deletions: 0, status: "added" },
      ],
    })

    await harness.context.session.diff(sessionID)

    expect(harness.store.session_diff).toEqual({
      [sessionID]: [
        { file: "src/a.ts", patch: "", additions: 4, deletions: 1, status: "modified" },
        { file: "src/b.ts", patch: "", additions: 2, deletions: 0, status: "added" },
      ],
    })
    harness.dispose()
  })
})
