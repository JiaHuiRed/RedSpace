import type { Page, Route } from "@playwright/test"
import type { SessionContextInspectResponse, SessionUsageResponse } from "@redcode-ai/sdk/v2/client"

const serverPort = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
export const apiPath = (path: string) => (url: URL) => url.port === serverPort && url.pathname === path

const emptyList = new Set([
  "/companion",
  "/skill",
  "/command",
  "/lsp",
  "/formatter",
  "/permission",
  "/question",
  "/background",
  "/provider/quota",
  "/vcs/status",
  "/vcs/diff",
  // 261013 Red soul 列表未 mock 时会吃到下方兜底的 {}，组件里 soulList.data?.find
  // 对对象取 find 直接 TypeError 崩掉整个 session 页（CI e2e 261008 Soul V1A 起稳定红）。
  "/soul",
  // 261123 Red 文件树预取走 file.list，兜底 {} 让 (x.data ?? []).map 崩成错误 toast。
  "/file",
  // 261126 Red FR-04 工作区名称只是可选装饰；兜底 {} 会让 Array.isArray 守卫退回 ID。
  "/experimental/workspace",
])
const emptyObject = new Set(["/global/config", "/config", "/provider/auth", "/mcp", "/session/status"])

export interface MockServerConfig {
  provider: { all: unknown[]; connected?: string[]; default?: Record<string, string> }
  directory: string
  project: unknown
  sessions: ({ id: string } & Record<string, unknown>)[]
  pageMessages: (sessionId: string, limit: number, before?: string) => { items: unknown[]; cursor?: string }
  // 261126 Red Flight Recorder 新路由：返回与真实契约一致的 { items, next }。
  // 不配置时给空页，避免兜底 {} 被当成有数据的面板。
  flightRecorder?: (sessionID: string, source: string, before?: string) => { items: unknown[]; next?: string }
  // 261126 Red FR-04 全局聚合/分页。回调拿完整 query 才能验证时间、provider、model、
  // session、workspace 与游标真的送到了服务端。
  flightRecorderSummary?: (query: URLSearchParams) => unknown
  flightRecorderRows?: (query: URLSearchParams) => unknown
}

const emptyGlobalSummary = {
  steps: {
    samples: 0,
    sessions: { main: 0, sub: 0 },
    usage: {
      samples: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cacheMiss: 0,
      cache: { input: 0, read: 0, samples: 0, excluded: { invalid: 0, incomplete: 0 } },
    },
    outcomes: { booked: 0, estimated: 0 },
    cost: [],
  },
  requests: {
    samples: 0,
    sessions: { main: 0, sub: 0 },
    usage: {
      samples: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cacheMiss: 0,
      cache: { input: 0, read: 0, samples: 0, excluded: { invalid: 0, incomplete: 0 } },
    },
    outcomes: { completed: 0, failed: 0, cancelled: 0, unknown: 0 },
    latency: { samples: 0, durationMs: {}, firstEventMs: {} },
  },
  ownership: {
    steps: {
      main: {
        samples: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cacheMiss: 0,
        cache: { input: 0, read: 0, samples: 0, excluded: { invalid: 0, incomplete: 0 } },
      },
      sub: {
        samples: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cacheMiss: 0,
        cache: { input: 0, read: 0, samples: 0, excluded: { invalid: 0, incomplete: 0 } },
      },
    },
    requests: {
      main: {
        samples: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cacheMiss: 0,
        cache: { input: 0, read: 0, samples: 0, excluded: { invalid: 0, incomplete: 0 } },
      },
      sub: {
        samples: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cacheMiss: 0,
        cache: { input: 0, read: 0, samples: 0, excluded: { invalid: 0, incomplete: 0 } },
      },
    },
  },
  models: [],
  workspaces: [],
  daily: [],
  mcp: { calls: 0, servers: [] },
  coverage: {
    steps: { scanned: 0, truncated: false },
    requests: { scanned: 0, truncated: false },
    mcp: { scanned: 0, truncated: false },
  },
  truncated: false,
  breakdownsTruncated: false,
  limits: { scan: 5000, pageScan: 1000, groups: 50, trendDays: 60 },
}

export async function mockRedCodeServer(page: Page, config: MockServerConfig) {
  const staticRoutes: Record<string, unknown> = {
    "/provider": config.provider,
    // 261122 Red 提交闸门的就绪信号来自 /config/providers（bootstrap 的 loadProvidersQuery）。
    // 缺这一路时 provider.all 为空 → local.ready() 恒 false、defaultModel() 无返回，
    // 提交被拦成 toast「Select an agent and model」，表现为 waitForRequest 超时。
    "/config/providers": { providers: config.provider.all, default: config.provider.default ?? {} },
    "/path": {
      state: config.directory,
      config: config.directory,
      worktree: config.directory,
      directory: config.directory,
      home: "C:/RedCode",
    },
    "/project": [config.project],
    "/project/current": config.project,
    "/agent": [{ name: "build", mode: "primary" }],
    "/vcs": { branch: "main", default_branch: "main" },
    "/session": config.sessions,
    "/experimental/session": config.sessions,
    "/session/usage": {
      range: "all",
      sessions: 0,
      messages: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      cost: 0,
      activeDays: 0,
      currentStreak: 0,
      longestStreak: 0,
      daily: [],
      models: [],
      dailyByModel: [],
    } satisfies SessionUsageResponse,
  }

  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url())
    if (url.port !== serverPort) return route.fallback()

    const path = url.pathname
    if (path === "/global/event" || path === "/event") return sse(route)
    if (emptyObject.has(path)) return serverJson(route, {})
    if (emptyList.has(path)) return serverJson(route, [])
    if (path in staticRoutes) return serverJson(route, staticRoutes[path])

    const sessionMatch = path.match(/^\/session\/([^/]+)$/)
    if (sessionMatch) {
      const session = config.sessions.find((s) => s.id === sessionMatch[1])
      return serverJson(route, session ?? {})
    }

    if (/^\/session\/[^/]+\/(children|todo|diff)$/.test(path)) return serverJson(route, [])

    // 261116 Red 计划胶囊补拉空闲会话 goal（4f3e9901）后，smoke 打开历史会话也会打这个
    // 路由。兜底的 {} 会被 sync 层写成缺 text 的 goal，session-plan-tab 的 text.trim()
    // 随即 TypeError 崩掉整页（同型第三次：261013 soul、261115 message-versions）。
    // 线上契约是「没钉目标回 404」（SDK goal 文档原文），但 smoke 断言零 console error，
    // 浏览器会把任何 404 记成资源加载错误——mock 回 200 + cleared goal，UI 对 cleared
    // 一律按无目标隐藏，与 404 写回 undefined 的最终渲染一致。
    if (/^\/session\/[^/]+\/goal$/.test(path)) {
      return serverJson(route, { status: "cleared", text: "", tokens_used: 0, turn_count: 0 })
    }

    // 261115 Red 消息树 Phase 3 的 version 列举：页面加载即请求，兜底 {} 会让
    // versionGroups 对对象取 find（TypeError）崩掉整树，顶栏动作槽位的按钮随之不渲染。
    if (/^\/session\/[^/]+\/message-versions$/.test(path)) return serverJson(route, [])

    // 261013 Red changes 页有严格形状校验（validatePage：latest/cursor 必须为安全整数），
    // 兜底的 {} 会触发 "invalid session changes page" console.error 挂掉冒烟断言。
    if (/^\/session\/[^/]+\/changes$/.test(path)) {
      return serverJson(route, { latest: -1, cursor: -1, oldest: null, changes: [] })
    }

    if (/^\/session\/[^/]+\/context-inspect$/.test(path)) {
      return serverJson(route, {
        providerID: "",
        modelID: "",
        time: 0,
        total: 0,
        system: { tokens: 0, confidence: "low", segments: [] },
        tools: { count: 0, tokens: 0, confidence: "low", top: [] },
        messages: { count: 0, tokens: 0, confidence: "low", byRole: [] },
      } satisfies SessionContextInspectResponse)
    }

    if (path === "/session/flight-recorder/summary") {
      return serverJson(route, config.flightRecorderSummary?.(url.searchParams) ?? emptyGlobalSummary)
    }

    if (path === "/session/flight-recorder/rows") {
      // FR-04 回归需要模拟分页请求失败：回调抛错时回 500，让真实 client 走错误分支，
      // 而不是把异常留在 route handler 里变成挂起请求。
      try {
        return serverJson(route, config.flightRecorderRows?.(url.searchParams) ?? { items: [], scanned: 0, truncated: false })
      } catch (error) {
        return route.fulfill({
          status: 500,
          contentType: "application/json",
          headers: { "access-control-allow-origin": "*" },
          body: JSON.stringify({ error: error instanceof Error ? error.message : String(error) }),
        })
      }
    }

    const flightRecorderMatch = path.match(/^\/session\/([^/]+)\/flight-recorder$/)
    if (flightRecorderMatch) {
      const page =
        config.flightRecorder?.(
          flightRecorderMatch[1],
          url.searchParams.get("source") ?? "steps",
          url.searchParams.get("before") ?? undefined,
        ) ?? { items: [] }
      return serverJson(route, page)
    }

    const messagesMatch = path.match(/^\/session\/([^/]+)\/message$/)
    if (messagesMatch) {
      const limit = Number(url.searchParams.get("limit") ?? 80)
      const before = url.searchParams.get("before") ?? undefined
      const pageData = config.pageMessages(messagesMatch[1], limit, before)
      return serverJson(route, pageData.items, pageData.cursor ? { "x-next-cursor": pageData.cursor } : undefined)
    }

    return serverJson(route, {})
  })
}

function serverJson(route: Route, body: unknown, headers?: Record<string, string>) {
  return json(route, body, 200, { "access-control-expose-headers": "x-next-cursor", ...headers })
}

export function json(route: Route, body: unknown, status = 200, headers?: Record<string, string>) {
  return route.fulfill({
    status,
    contentType: "application/json",
    headers: { "access-control-allow-origin": "*", ...headers },
    body: JSON.stringify(body ?? null),
  })
}

function sse(route: Route) {
  return route.fulfill({ status: 200, contentType: "text/event-stream", body: ": ok\n\n" })
}
