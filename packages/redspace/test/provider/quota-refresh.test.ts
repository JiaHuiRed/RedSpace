import { expect, mock, test } from "bun:test"
// 261018 Red 静态展开真模块：mock 是进程级替换，只提供 fetchWithProxy 会让同进程后加载的
// 文件（如 proxy-dispatcher）拿到 undefined 的 shouldProxy。
import { advanceAuth } from "@/auth/revision"
import * as proxyModule from "@/util/proxy"

const pending = new Map<string, Array<(response: Response) => void>>()
let calls = 0
let lastURL = ""
const signals = new Map<string, AbortSignal>()

void mock.module("@/util/proxy", () => ({
  ...proxyModule,
  fetchWithProxy: (url: string, options: { headers?: HeadersInit; signal?: AbortSignal }) => {
    lastURL = url
    const authorization = new Headers(options.headers).get("authorization") ?? ""
    if (options.signal) signals.set(authorization, options.signal)
    calls += 1
    return new Promise<Response>((resolve) => {
      pending.set(authorization, [...(pending.get(authorization) ?? []), resolve])
    })
  },
}))

const ProviderQuota = await import("@/provider/quota")

function response(level: string, status = 200) {
  return new Response(
    JSON.stringify({
      success: true,
      data: {
        level,
        limits: [{ type: "CREDIT_LIMIT", unit: 3, percentage: 12, nextResetTime: Date.now() + 1_800_000 }],
      },
    }),
    { status },
  )
}

async function waitForRequest(authorization: string) {
  for (let attempt = 0; attempt < 20 && !(pending.get(authorization)?.length); attempt++) {
    await Bun.sleep(0)
  }
  expect(pending.get(authorization)?.length).toBeGreaterThan(0)
}

function resolvePending(authorization: string, level: string, status = 200) {
  pending.get(authorization)?.shift()?.(response(level, status))
}

test("independent usage endpoints start together, prefer configured keys, and isolate failures", async () => {
  ProviderQuota.clear()
  pending.clear()
  signals.clear()
  const refresh = ProviderQuota.refreshConfigured({
    "zhipuai-coding-plan": { options: { apiKey: "configured" }, key: "unused" },
    "zai-coding-plan": { options: {}, key: "zai" },
    "opencode-go": { options: {}, key: "go" },
  })
  expect([...pending.keys()].sort()).toEqual(["Bearer go", "configured", "zai"])
  advanceAuth("zai-coding-plan")
  expect(signals.get("zai")?.aborted).toBe(true)
  expect(signals.get("configured")?.aborted).toBe(false)
  resolvePending("zai", "stale")
  resolvePending("Bearer go", "unavailable", 503)
  resolvePending("configured", "NEW")
  await refresh
  expect(ProviderQuota.list().map((item) => item.planType)).toEqual(["NEW"])
})

test("a login change retires old snapshots and rejects an in-flight quota after logout", async () => {
  ProviderQuota.clear()
  pending.clear()
  const id = "zhipuai-coding-plan"
  const start = ProviderQuota.refreshCodingPlan(id, "old-key")
  await waitForRequest("old-key")
  resolvePending("old-key", "OLD")
  await start
  expect(ProviderQuota.list()).toHaveLength(1)
  const pendingRefresh = ProviderQuota.refreshCodingPlan(id, "old-key")
  await waitForRequest("old-key")
  advanceAuth("openai")
  expect(ProviderQuota.list()).toHaveLength(1)
  advanceAuth(id)
  expect(ProviderQuota.list()).toEqual([])
  resolvePending("old-key", "OLD")
  await pendingRefresh
  expect(ProviderQuota.list()).toEqual([])
})

test("does not let an older credential refresh overwrite the latest snapshot", async () => {
  ProviderQuota.clear()
  pending.clear()
  calls = 0

  const oldRefresh = ProviderQuota.refreshCodingPlan("zhipuai-coding-plan", "old-key")
  await waitForRequest("old-key")
  const newRefresh = ProviderQuota.refreshCodingPlan("zhipuai-coding-plan", "new-key")
  await waitForRequest("new-key")

  resolvePending("new-key", "NEW")
  resolvePending("old-key", "OLD")
  await Promise.all([oldRefresh, newRefresh])

  expect(ProviderQuota.get("zhipuai-coding-plan")?.planType).toBe("NEW")
})

test("clears the previous snapshot when a new credential refresh fails", async () => {
  ProviderQuota.clear()
  pending.clear()
  calls = 0

  const oldRefresh = ProviderQuota.refreshCodingPlan("zhipuai-coding-plan", "old-key")
  await waitForRequest("old-key")
  resolvePending("old-key", "OLD")
  await oldRefresh
  expect(ProviderQuota.get("zhipuai-coding-plan")?.planType).toBe("OLD")

  const newRefresh = ProviderQuota.refreshCodingPlan("zhipuai-coding-plan", "new-key")
  await waitForRequest("new-key")
  resolvePending("new-key", "FAILED", 401)
  await newRefresh

  expect(ProviderQuota.get("zhipuai-coding-plan")).toBeUndefined()
})

test("shares a refresh already in flight for the same credential", async () => {
  ProviderQuota.clear()
  pending.clear()
  calls = 0

  const first = ProviderQuota.refreshCodingPlan("zhipuai-coding-plan", "same-key")
  await waitForRequest("same-key")
  const second = ProviderQuota.refreshCodingPlan("zhipuai-coding-plan", "same-key")
  resolvePending("same-key", "SAME")
  await Promise.all([first, second])

  expect(calls).toBe(1)
  expect(ProviderQuota.get("zhipuai-coding-plan")?.planType).toBe("SAME")
})

test("starts a new refresh when a credential is restored after switching away", async () => {
  ProviderQuota.clear()
  pending.clear()
  calls = 0

  const firstA = ProviderQuota.refreshCodingPlan("zhipuai-coding-plan", "a-key")
  await waitForRequest("a-key")
  const b = ProviderQuota.refreshCodingPlan("zhipuai-coding-plan", "b-key")
  await waitForRequest("b-key")
  const secondA = ProviderQuota.refreshCodingPlan("zhipuai-coding-plan", "a-key")
  await waitForRequest("a-key")

  resolvePending("b-key", "B")
  resolvePending("a-key", "A1")
  await waitForRequest("a-key")
  resolvePending("a-key", "A2")
  await Promise.all([firstA, b, secondA])

  expect(calls).toBe(3)
  expect(ProviderQuota.get("zhipuai-coding-plan")?.planType).toBe("A2")
})

test("fetches Go usage with bearer authentication and publishes a monthly window", async () => {
  ProviderQuota.clear()
  pending.clear()
  const refresh = ProviderQuota.refreshOpenCodeGo("go-key")
  await waitForRequest("Bearer go-key")
  expect(lastURL).toBe("https://opencode.ai/zen/go/v1/usage")
  pending.get("Bearer go-key")?.shift()?.(Response.json({
    usage: {
      rolling: { status: "ok", percent: 12, resetsAt: "2026-11-04T08:00:00Z" },
      weekly: { status: "ok", percent: 23, resetsAt: "2026-11-09T00:00:00Z" },
      monthly: { status: "ok", percent: 34, resetsAt: "2026-12-04T03:00:00Z" },
    },
  }))
  await refresh
  expect(ProviderQuota.get("opencode-go")?.monthly?.usedPercent).toBe(34)
})
