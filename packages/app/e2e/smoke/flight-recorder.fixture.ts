const usage = (overrides: Record<string, unknown> = {}) => ({
  samples: 3,
  input: 3000,
  output: 510,
  cacheRead: 1060,
  cacheWrite: 0,
  cacheMiss: 1940,
  cache: { input: 3000, read: 1060, samples: 3, excluded: { invalid: 0, incomplete: 0 } },
  ...overrides,
})

export const summary = {
  steps: {
    samples: 4,
    sessions: { main: 2, sub: 1 },
    usage: usage(),
    outcomes: { booked: 4, estimated: 0 },
    cost: [{ currency: "USD", booked: 0.42, estimated: 0.05, samples: 3, missing: 1 }],
  },
  requests: {
    samples: 3,
    sessions: { main: 1, sub: 1 },
    usage: usage({ samples: 3, input: 2500, output: 300, cacheRead: 500, cache: { input: 2500, read: 500, samples: 3, excluded: { invalid: 0, incomplete: 0 } } }),
    outcomes: { completed: 1, failed: 1, cancelled: 1, unknown: 0 },
    latency: {
      samples: 2,
      durationMs: { p50: 1200, p95: 2400, max: 2600 },
      firstEventMs: { p50: 300, p95: 400, max: 500 },
    },
  },
  ownership: {
    steps: { main: usage({ samples: 3 }), sub: usage({ samples: 1 }) },
    requests: { main: usage({ samples: 2 }), sub: usage({ samples: 1 }) },
  },
  models: [{ providerID: "redcode", modelID: "claude-opus-4-6", steps: { samples: 4, sessions: { main: 2, sub: 1 }, usage: usage(), outcomes: { booked: 4, estimated: 0 }, cost: [] }, requests: { samples: 3, sessions: { main: 1, sub: 1 }, usage: usage(), outcomes: { completed: 1, failed: 1, cancelled: 1, unknown: 0 }, latency: { samples: 0, durationMs: {}, firstEventMs: {} } } }],
  workspaces: [{ workspaceID: null, steps: { samples: 4, sessions: { main: 2, sub: 1 }, usage: usage(), outcomes: { booked: 4, estimated: 0 }, cost: [] }, requests: { samples: 3, sessions: { main: 1, sub: 1 }, usage: usage(), outcomes: { completed: 1, failed: 1, cancelled: 1, unknown: 0 }, latency: { samples: 0, durationMs: {}, firstEventMs: {} } } }],
  daily: [],
  mcp: {
    calls: 7,
    servers: [
      { server: "webqa", calls: 4 },
      { server: "fff", calls: 3 },
    ],
  },
  coverage: {
    steps: { from: 1700000080000, to: 1700000100000, scanned: 5, truncated: false },
    requests: { from: 1700000200000, to: 1700000200000, scanned: 4, truncated: false },
    mcp: { from: 1700000080000, to: 1700000200000, scanned: 7, truncated: false },
  },
  truncated: false,
  // 服务端明确说明还有更旧窗口：界面必须显示“只覆盖最新扫描窗口”，不能当成完整历史。
  next: "summary-older",
  breakdownsTruncated: false,
  limits: { scan: 5000, pageScan: 1000, groups: 50, trendDays: 60 },
  // 故意用非 128 的值验证界面只认服务端报告，不把默认 128/100000 写成当前生效值。
  retention: { requestsPerSession: 640 },
}
