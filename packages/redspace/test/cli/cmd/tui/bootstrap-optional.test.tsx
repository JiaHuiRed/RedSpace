/** @jsxImportSource @opentui/solid */
import { describe, expect, spyOn, test } from "bun:test"
import * as Log from "@redcode-ai/core/util/log"
import { directory, json, mount, wait } from "./sync-fixture"
import type { GlobalEvent } from "@redcode-ai/sdk/v2"

function captureWarnings() {
  return spyOn(Log.Default, "warn").mockImplementation(() => {})
}

function failed(warnings: ReturnType<typeof captureWarnings>, endpoint: string) {
  return warnings.mock.calls.some(
    ([message, extra]) => message === "tui bootstrap request failed" && extra?.endpoint === endpoint,
  )
}

function reboot(emit: (event: GlobalEvent) => Promise<void>) {
  return emit({
    directory,
    project: "proj_test",
    payload: { id: "evt_disposed", type: "server.instance.disposed", properties: { directory } },
  })
}

const sessionPayload = {
  id: "ses_optional",
  title: "optional",
  time: { created: 0, updated: 0 },
  version: "1.14.42",
  directory,
  project_id: "proj_test",
}

describe("tui bootstrap optional phase", () => {
  test("a late bootstrap cannot roll a live Pro quota back to Plus", async () => {
    const pending = Promise.withResolvers<Response>()
    await using view = await mount(({ pathname }) => (pathname === "/provider/quota" ? pending.promise : undefined))

    const { sync, emit } = view
    const week = { usedPercent: 12, windowMinutes: 10080, resetAfterSeconds: 0, resetAt: 0 }
    const pro = { providerID: "openai", accountID: "same", planType: "pro", primary: week, capturedAt: 3 }
    const plus = { ...pro, planType: "plus", primary: { ...week, windowMinutes: 300 }, secondary: week, capturedAt: 2 }
    const update = (properties: typeof pro) =>
      emit({
        directory,
        project: "proj_test",
        payload: { id: `quota_${properties.capturedAt}`, type: "provider.quota.updated", properties },
      })
    await update(plus)
    expect(sync.data.provider_quota[0]?.planType).toBe("plus")
    await update(pro)
    expect(sync.data.provider_quota[0]?.planType).toBe("pro")
    pending.resolve(json([plus, { ...plus, accountID: "other" }]))
    await wait(() => sync.data.provider_quota.length === 2)
    expect(sync.data.provider_quota[0]).toEqual(pro)
    expect(sync.data.provider_quota[0].secondary).toBeUndefined()
    expect(sync.data.provider_quota[1].planType).toBe("plus")
  })

  // The generated SDK rejects malformed JSON but resolves HTTP errors as an error envelope.
  for (const [failure, response] of [
    ["invalid JSON", () => new Response("not json", { headers: { "content-type": "application/json" } })],
    ["HTTP 500", () => json([], { status: 500 })],
  ] as const) {
    test(`optional endpoints returning ${failure} keep defaults and allow session loading`, async () => {
      using warnings = captureWarnings()
      await using view = await mount(({ pathname }) => {
        if (pathname === "/session") return json([sessionPayload])
        if (["/lsp", "/provider/quota", "/vcs"].includes(pathname)) return response()
      })
      const { sync } = view
      expect(sync.status).toBe("complete")
      expect(sync.data.session.map((s) => s.id)).toEqual(["ses_optional"])
      await wait(() => ["lsp.status", "provider.quota", "vcs.get"].every((endpoint) => failed(warnings, endpoint)))
      expect(sync.data.lsp).toEqual([])
      expect(sync.data.provider_quota).toEqual([])
      expect(sync.data.vcs).toBeUndefined()
    })
  }

  test("late session.status snapshot does not resurrect sessions gone idle during fetch", async () => {
    const pending = Promise.withResolvers<Response>()
    await using view = await mount(({ pathname }) => (pathname === "/session/status" ? pending.promise : undefined))
    const { emit, sync } = view
    await emit({
      directory,
      project: "proj_test",
      payload: {
        id: "evt_race",
        type: "session.status",
        properties: { sessionID: "ses_race", status: { type: "idle" } },
      },
    })
    expect(sync.data.session_status.ses_race?.type).toBe("idle")
    pending.resolve(json({ ses_race: { type: "busy" }, ses_snapshot: { type: "busy" } }))
    await wait(() => sync.data.session_status.ses_snapshot?.type === "busy")
    expect(sync.data.session_status.ses_race).toEqual({ type: "idle" })
  })
})

// 261113 Red bootstrap 悬挂回归。修复前：第一阶段把 console.state 一起 await，一次悬挂
// 就把首屏/partial 卡死；第二阶段用一个 allSettled 统住 complete，任一可选请求悬挂就永远
// 停在 partial（--session --fork 永不触发）。修复后各请求各自落地，complete 只等
// session 列表；迟到的结果按 bootstrap generation 丢弃旧一轮。
describe("tui bootstrap hanging requests", () => {
  test("hanging console.state does not block first screen or complete and still lands", async () => {
    const pending = Promise.withResolvers<Response>()
    await using view = await mount(({ pathname }) =>
      pathname === "/experimental/console" ? pending.promise : undefined,
    )
    const { sync } = view

    // mount() 默认等到 complete：修复前这里会超时（console.state 挂着，status 停在 loading）
    expect(sync.status).toBe("complete")
    expect(sync.data.console_state.consoleManagedProviders).toEqual([])
    pending.resolve(json({ consoleManagedProviders: ["anthropic"], switchableOrgCount: 2 }))
    await wait(() => sync.data.console_state.consoleManagedProviders.length === 1)
    expect(sync.data.console_state.switchableOrgCount).toBe(2)
  })

  test("hanging mcp.status does not block complete and applies when it lands", async () => {
    const pending = Promise.withResolvers<Response>()
    await using view = await mount(({ pathname }) => (pathname === "/mcp" ? pending.promise : undefined))
    const { sync } = view

    // 修复前：可选阶段 allSettled 等这个请求，complete 永不触发（mount 超时）
    expect(sync.status).toBe("complete")
    expect(sync.data.mcp).toEqual({})
    pending.resolve(json({ slow: { status: "connected" } }))
    await wait(() => sync.data.mcp.slow?.status === "connected")
  })

  test("hanging permission.list is still fetched and merges live events", async () => {
    const pending = Promise.withResolvers<Response>()
    await using view = await mount(({ pathname }) => (pathname === "/permission" ? pending.promise : undefined))
    const { sync, emit } = view

    expect(sync.status).toBe("complete")
    const asked = {
      directory,
      project: "proj_test",
      payload: {
        id: "evt_permission_asked",
        type: "permission.asked",
        properties: {
          id: "per_1",
          sessionID: "ses_perm",
          permission: "edit",
          patterns: ["*"],
          metadata: {},
          always: [],
        },
      },
    } satisfies GlobalEvent
    await emit(asked)
    expect(sync.data.permission.ses_perm).toHaveLength(1)
    // 快照在 ask 之后才回来且不含这条（服务端取快照时它还没出现）：恢复不能被跳过，
    // 也不能把悬挂期间收到的权限请求按旧快照抹掉。
    pending.resolve(json([{ ...asked.payload.properties, sessionID: "ses_other", id: "per_2" }]))
    await wait(() => sync.data.permission.ses_other?.[0]?.id === "per_2")
    expect(sync.data.permission["ses_perm"]?.map((request) => request.id)).toEqual(["per_1"])
  })

  test("complete waits for session.list so a forked session is not overwritten", async () => {
    const pending = Promise.withResolvers<Response>()
    await using view = await mount(
      (url) => {
        if (url.pathname === "/session") return pending.promise
      },
      { waitFor: "partial" },
    )
    const { sync } = view

    // --session --fork 在 complete 时 fork，列表还没落地就 fork 会被迟到的列表覆盖。
    expect(sync.status).toBe("partial")
    await wait(() => sync.data.vcs?.branch === "main")
    expect(sync.status).toBe("partial")
    expect(sync.data.session).toEqual([])
    pending.resolve(json([sessionPayload]))
    await wait(() => sync.status === "complete")
    expect(sync.data.session.map((session) => session.id)).toEqual(["ses_optional"])
  })

  test("a stale bootstrap cannot overwrite the newer generation's results", async () => {
    const gates: Array<(value: Response) => void> = []
    await using view = await mount((url) => {
      if (url.pathname === "/experimental/console") return new Promise<Response>((resolve) => gates.push(resolve))
    })
    const { sync, emit } = view

    expect(gates).toHaveLength(1)
    // instance.disposed 会让 Sync 重新 bootstrap 一轮；两轮各持一个 console.state 响应。
    await reboot(emit)
    await wait(() => gates.length === 2)

    gates[1]!(json({ consoleManagedProviders: ["new"], switchableOrgCount: 1 }))
    await wait(() => sync.data.console_state.consoleManagedProviders.includes("new"))
    // 旧一轮的响应迟到：它不能盖掉新一轮已写入的结果。
    const stale = json({ consoleManagedProviders: ["old"], switchableOrgCount: 9 })
    gates[0]!(stale)
    await wait(() => stale.bodyUsed)
    expect(sync.data.console_state.consoleManagedProviders).toEqual(["new"])
    expect(sync.data.console_state.switchableOrgCount).toBe(1)
  })

  // 261113 Red 恢复类请求的时序：在本轮第一个 await 之前发出，旧一轮的在途快照被同步
  // 顶掉，不会在 phase1 的 await 窗口里写进 store。
  test("recovery requests start before the blocking phase settles", async () => {
    const providersPending = Promise.withResolvers<Response>()
    await using view = await mount(
      (url) => {
        if (url.pathname === "/config/providers") return providersPending.promise
      },
      { waitFor: "none" },
    )
    const { sync, urls } = view

    // 阻塞阶段（providers）还悬着，首屏仍是 loading；恢复类请求已经各自发出。
    expect(sync.status).toBe("loading")
    await wait(() => urls.some((url) => url.pathname === "/session/status"))
    await wait(() => urls.some((url) => url.pathname === "/question"))
    await wait(() => urls.some((url) => url.pathname === "/permission"))
    providersPending.resolve(json({ providers: {}, default: {} }))
    await wait(() => sync.status === "complete")
  })

  // 261113 Red 逐项失败：一个请求永久悬挂时，其它请求的失败仍按端点立即落日志
  // （旧实现要等 allSettled 全部落地才聚合，悬挂会把其余失败一起埋掉）。
  test("optional failures are logged per endpoint while another request hangs", async () => {
    using warnings = captureWarnings()

    const hanging = Promise.withResolvers<Response>().promise
    await using view = await mount((url) => {
      if (url.pathname === "/mcp") return hanging
      if (url.pathname === "/lsp") return new Response("not json", { headers: { "content-type": "application/json" } })
    })
    const { sync } = view

    expect(sync.status).toBe("complete")
    await wait(() => failed(warnings, "lsp.status"))
    // 悬挂的 mcp.status 还没失败，也就不该有它的失败记录——逐项记录，不是批量。
    expect(failed(warnings, "mcp.status")).toBe(false)
  })

  // 261113 Red 未设 throwOnError 的可选请求：HTTP 500 返回 { error } 而不是 reject。
  // 不能当成功回填空值（重启后会把已有状态抹掉），也不能静默——按 endpoint 记失败，
  // store 保留既有数据。
  test("HTTP 500 on an optional endpoint keeps existing data and logs the endpoint", async () => {
    using warnings = captureWarnings()
    let failVcs = false

    await using view = await mount((url) => {
      if (url.pathname === "/vcs") return failVcs ? json({ error: "boom" }, { status: 500 }) : json({ branch: "main" })
    })
    const { sync, emit } = view

    await wait(() => sync.data.vcs?.branch === "main")
    failVcs = true
    // 第二轮 bootstrap 命中的 /vcs 是 500：envelope 的 error 必须被识别成失败。
    await reboot(emit)
    await wait(() => failed(warnings, "vcs.get"))
    // 失败不写 store：既有数据保留，没有被空值覆盖。
    expect(sync.data.vcs?.branch).toBe("main")
  })

  // 261113 Red 早期失败必须立即可观测：console/session 在阻塞阶段开始就创建，若它们先
  // reject 而 blocking 悬挂，旧实现要等 startBackground 才接错（未处理 rejection + 无日志）。
  // 同时列表失败不能标 complete（--session --fork 依赖列表），首页仍停在可用的 partial。
  test("early console/session failures are logged during blocking and withhold complete", async () => {
    using warnings = captureWarnings()
    const providersPending = Promise.withResolvers<Response>()

    await using view = await mount(
      (url) => {
        if (url.pathname === "/config/providers") return providersPending.promise
        if (url.pathname === "/experimental/console") return json({ error: "boom" }, { status: 500 })
        if (url.pathname === "/session") return json({ error: "boom" }, { status: 500 })
      },
      { waitFor: "none" },
    )
    const { sync } = view

    // 阻塞阶段还悬着：两个先建好的请求已经失败，失败必须在 phase1 期间就按 endpoint 记录。
    expect(sync.status).toBe("loading")
    await wait(() => failed(warnings, "console.state"))
    await wait(() => failed(warnings, "session.list"))
    providersPending.resolve(json({ providers: {}, default: {} }))
    // Listing failed. Wait for the decision to withhold complete, then check the visible state.
    await wait(() => warnings.mock.calls.some(([message]) => message === "tui bootstrap complete withheld"))
    expect(sync.status).toBe("partial")
    expect(sync.data.session).toEqual([])
  })

  // 261113 Red console.state 失败时也不能回填 emptyConsoleState：首次用默认，
  // 重新 bootstrap 失败必须保留已装载的值。
  test("HTTP 500 on console.state keeps the previously loaded value", async () => {
    using warnings = captureWarnings()
    let failConsole = false

    await using view = await mount((url) => {
      if (url.pathname === "/experimental/console")
        return failConsole
          ? json({ error: "boom" }, { status: 500 })
          : json({ consoleManagedProviders: ["anthropic"], switchableOrgCount: 1 })
    })
    const { sync, emit } = view

    await wait(() => sync.data.console_state.consoleManagedProviders.includes("anthropic"))
    failConsole = true
    await reboot(emit)
    await wait(() => failed(warnings, "console.state"))
    expect(sync.data.console_state.consoleManagedProviders).toEqual(["anthropic"])
    expect(sync.data.console_state.switchableOrgCount).toBe(1)
  })
})
