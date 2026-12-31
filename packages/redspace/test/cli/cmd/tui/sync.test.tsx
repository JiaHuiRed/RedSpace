/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import { directory, json, mount, wait, worktree } from "./sync-fixture"
import type { GlobalEvent } from "@redcode-ai/sdk/v2"

function branchEvent(branch: string, workspace?: string): GlobalEvent {
  return {
    directory: "/tmp/other",
    project: "proj_test",
    workspace,
    payload: { id: `evt_vcs_${branch}`, type: "vcs.branch.updated", properties: { branch } },
  }
}

describe("tui sync", () => {
  function openSession(messages: () => Response) {
    const session = {
      id: "ses_large",
      title: "history",
      time: { created: 0, updated: 0 },
      version: "1.14.42",
      directory,
      project_id: "proj_test",
    }
    return mount(({ pathname }) => {
      if (pathname === "/session") return json([session])
      if (pathname === "/session/ses_large") return json(session)
      if (pathname === "/session/ses_large/message") return messages()
      if (pathname === "/session/ses_large/todo" || pathname === "/session/ses_large/diff") return json([])
    })
  }

  test("opening a session fetches its diff without patch bodies", async () => {
    await using view = await openSession(() => json([]))
    await view.sync.session.sync("ses_large")
    const diffs = view.urls.filter((url) => url.pathname === "/session/ses_large/diff")
    expect(diffs.map((url) => url.searchParams.get("patch"))).toEqual(["false"])
  })

  // #26560, RC-P1-03. A failed fetch must leave the session eligible for retry.
  test("a failed message request reports the server error and retries on the next open", async () => {
    let failed = true
    await using view = await openSession(() =>
      failed ? json({ message: "history unavailable" }, { status: 500 }) : json([]),
    )
    const { sync } = view
    await expect(sync.session.sync("ses_large")).rejects.toThrow("history unavailable")
    expect(sync.data.message.ses_large).toBeUndefined()
    failed = false
    await sync.session.sync("ses_large")
    expect(sync.data.message.ses_large).toEqual([])
  })

  // Turning off the directory filter requests all projects (f25f0b29).
  test("refresh scopes sessions by default and lists global sessions when disabled", async () => {
    await using view = await mount()
    const { kv, sync, session } = view

    expect(kv.get("session_directory_filter_enabled", true)).toBe(true)
    expect(session.at(-1)?.searchParams.get("scope")).toBeNull()
    expect(session.at(-1)?.searchParams.get("path")).toBe("packages/redcode")

    kv.set("session_directory_filter_enabled", false)
    await sync.session.refresh()

    expect(session.at(-1)?.searchParams.get("scope")).toBe("global")
    expect(session.at(-1)?.searchParams.get("path")).toBeNull()
  })

  test("vcs branch updates only apply for the active workspace", async () => {
    await using view = await mount()
    const { emit, project, sync } = view

    await wait(() => sync.data.vcs?.branch === "main")
    project.workspace.set("ws_a")
    await emit(branchEvent("other", "ws_b"))

    expect(sync.data.vcs?.branch).toBe("main")

    await emit(branchEvent("feature", "ws_a"))

    expect(sync.data.vcs?.branch).toBe("feature")
  })

  // 261110 Red 阅读锚点被新消息挤出默认窗口时向前补取；压缩摘要处必须停住，
  // 不能再把被摘要覆盖的旧消息放回界面。
  test("loadEarlier pages history backwards and stops at a compaction summary", async () => {
    const paged = "ses_paging"
    const compacted = "ses_compacted"
    const before = [] as string[]
    const info = (sessionID: string, id: string, created: number, extra: Record<string, unknown> = {}) => ({
      info: {
        id,
        sessionID,
        role: "assistant",
        time: { created, completed: created },
        providerID: "test",
        modelID: "test",
        mode: "test",
        agent: "test",
        path: { cwd: directory, root: worktree },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        ...extra,
      },
      parts: [],
    })
    const session = (id: string) => ({
      id,
      title: id,
      time: { created: 0, updated: 0 },
      version: "1.14.42",
      directory,
      project_id: "proj_test",
    })
    await using view = await mount((url) => {
      if (!url.pathname.startsWith(`/session/${paged}`) && !url.pathname.startsWith(`/session/${compacted}`))
        return undefined
      const sessionID = url.pathname.startsWith(`/session/${paged}`) ? paged : compacted
      if (url.pathname === `/session/${sessionID}`) return json(session(sessionID))
      if (url.pathname === `/session/${sessionID}/todo`) return json([])
      if (url.pathname === `/session/${sessionID}/diff`) return json([])
      if (url.pathname !== `/session/${sessionID}/message`) return new Response("", { status: 404 })
      const cursor = url.searchParams.get("before")
      if (!cursor) {
        return sessionID === paged
          ? json([info(sessionID, "msg_new_1", 10), info(sessionID, "msg_new_2", 20)])
          : json([info(sessionID, "msg_new", 10)])
      }
      before.push(`${sessionID}:${cursor}`)
      // 压缩摘要不在首屏（服务端 after 排他），但一定出现在往前翻的那一页里。
      return sessionID === paged
        ? json([info(sessionID, "msg_old", 1)])
        : json([info(sessionID, "msg_old", 1), info(sessionID, "msg_summary", 2, { summary: true, finish: "stop" })])
    })
    const { sync } = view

    await sync.session.sync(paged)
    expect(sync.data.message[paged]?.map((message) => message.id)).toEqual(["msg_new_1", "msg_new_2"])

    expect(await sync.session.loadEarlier(paged)).toBe(true)
    expect(before).toEqual([`${paged}:msg_new_1`])
    expect(sync.data.message[paged]?.map((message) => message.id)).toEqual(["msg_old", "msg_new_1", "msg_new_2"])

    await sync.session.sync(compacted)
    expect(await sync.session.loadEarlier(compacted)).toBe(false)
    expect(before).toEqual([`${paged}:msg_new_1`, `${compacted}:msg_new`])
    expect(sync.data.message[compacted]?.map((message) => message.id)).toEqual(["msg_new"])
  })
})
