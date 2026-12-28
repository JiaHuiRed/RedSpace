import { describe, expect, test } from "bun:test"
import {
  CodexAuthPlugin,
  parseJwtClaims,
  extractAccountIdFromClaims,
  extractAccountId,
  type IdTokenClaims,
} from "../../src/plugin/codex"
import { codexTurnKey } from "../../src/session/llm/request"
import { RequestEvidence } from "../../src/session/request-evidence"

function createTestJwt(payload: object): string {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return `${header}.${body}.sig`
}

// 真实可解码的 1×1 PNG；12 字节截断头会被 image wire 的完整容器校验拒绝。
const IMAGE_PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
    "base64",
  ),
)

describe("plugin.codex", () => {
  describe("parseJwtClaims", () => {
    test("parses valid JWT with claims", () => {
      const payload = { email: "test@example.com", chatgpt_account_id: "acc-123" }
      const jwt = createTestJwt(payload)
      const claims = parseJwtClaims(jwt)
      expect(claims).toEqual(payload)
    })

    test("returns undefined for JWT with less than 3 parts", () => {
      expect(parseJwtClaims("invalid")).toBeUndefined()
      expect(parseJwtClaims("only.two")).toBeUndefined()
    })

    test("returns undefined for invalid base64", () => {
      expect(parseJwtClaims("a.!!!invalid!!!.b")).toBeUndefined()
    })

    test("returns undefined for invalid JSON payload", () => {
      const header = Buffer.from("{}").toString("base64url")
      const invalidJson = Buffer.from("not json").toString("base64url")
      expect(parseJwtClaims(`${header}.${invalidJson}.sig`)).toBeUndefined()
    })
  })

  describe("extractAccountIdFromClaims", () => {
    test("extracts chatgpt_account_id from root", () => {
      const claims: IdTokenClaims = { chatgpt_account_id: "acc-root" }
      expect(extractAccountIdFromClaims(claims)).toBe("acc-root")
    })

    test("extracts chatgpt_account_id from nested https://api.openai.com/auth", () => {
      const claims: IdTokenClaims = {
        "https://api.openai.com/auth": { chatgpt_account_id: "acc-nested" },
      }
      expect(extractAccountIdFromClaims(claims)).toBe("acc-nested")
    })

    test("prefers root over nested", () => {
      const claims: IdTokenClaims = {
        chatgpt_account_id: "acc-root",
        "https://api.openai.com/auth": { chatgpt_account_id: "acc-nested" },
      }
      expect(extractAccountIdFromClaims(claims)).toBe("acc-root")
    })

    test("extracts from organizations array as fallback", () => {
      const claims: IdTokenClaims = {
        organizations: [{ id: "org-123" }, { id: "org-456" }],
      }
      expect(extractAccountIdFromClaims(claims)).toBe("org-123")
    })

    test("returns undefined when no accountId found", () => {
      const claims: IdTokenClaims = { email: "test@example.com" }
      expect(extractAccountIdFromClaims(claims)).toBeUndefined()
    })
  })

  describe("extractAccountId", () => {
    test("extracts from id_token first", () => {
      const idToken = createTestJwt({ chatgpt_account_id: "from-id-token" })
      const accessToken = createTestJwt({ chatgpt_account_id: "from-access-token" })
      expect(
        extractAccountId({
          id_token: idToken,
          access_token: accessToken,
          refresh_token: "rt",
        }),
      ).toBe("from-id-token")
    })

    test("falls back to access_token when id_token has no accountId", () => {
      const idToken = createTestJwt({ email: "test@example.com" })
      const accessToken = createTestJwt({
        "https://api.openai.com/auth": { chatgpt_account_id: "from-access" },
      })
      expect(
        extractAccountId({
          id_token: idToken,
          access_token: accessToken,
          refresh_token: "rt",
        }),
      ).toBe("from-access")
    })

    test("returns undefined when no tokens have accountId", () => {
      const token = createTestJwt({ email: "test@example.com" })
      expect(
        extractAccountId({
          id_token: token,
          access_token: token,
          refresh_token: "rt",
        }),
      ).toBeUndefined()
    })

    test("handles missing id_token", () => {
      const accessToken = createTestJwt({ chatgpt_account_id: "acc-123" })
      expect(
        extractAccountId({
          id_token: "",
          access_token: accessToken,
          refresh_token: "rt",
        }),
      ).toBe("acc-123")
    })
  })

 // 261118 Red 白名单改成版本门槛：6.x 全放行（含尚未发布的 6.3/7，防第四次手抄重演），
 // 5.x 与无版本号型号（gpt-reserve / codex-auto-review）一律挡掉。
 test("admits GPT-6+ by version gate and filters older models", async () => {
   const hooks = await CodexAuthPlugin({
     client: {} as never,
     project: {} as never,
     directory: "",
     worktree: "",
     experimental_workspace: {
       register() {},
     },
     serverUrl: new URL("https://example.com"),
     $: {} as never,
   })

   const models = await hooks.provider!.models!(
     {
       id: "openai",
       models: {
         "gpt-5.5": {
           id: "gpt-5.5",
           providerID: "openai",
           api: { id: "gpt-5.5", url: "https://api.openai.com/v1", npm: "@ai-sdk/openai" },
         },
         "gpt-5.6-luna": {
           id: "gpt-5.6-luna",
           providerID: "openai",
           api: { id: "gpt-5.6-luna", url: "https://api.openai.com/v1", npm: "@ai-sdk/openai" },
         },
         "gpt-reserve": {
           id: "gpt-reserve",
           providerID: "openai",
           api: { id: "gpt-reserve", url: "https://api.openai.com/v1", npm: "@ai-sdk/openai" },
         },
         "gpt-6-astra": {
           id: "gpt-6-astra",
           providerID: "openai",
           api: { id: "gpt-6-astra", url: "https://api.openai.com/v1", npm: "@ai-sdk/openai" },
         },
         "gpt-6-sol": {
           id: "gpt-6-sol",
           providerID: "openai",
           api: { id: "gpt-6-sol", url: "https://api.openai.com/v1", npm: "@ai-sdk/openai" },
         },
         "gpt-6-luna": {
           id: "gpt-6-luna",
           providerID: "openai",
           api: { id: "gpt-6-luna", url: "https://api.openai.com/v1", npm: "@ai-sdk/openai" },
         },
         "gpt-6.1-sol": {
           id: "gpt-6.1-sol",
           providerID: "openai",
           api: { id: "gpt-6.1-sol", url: "https://api.openai.com/v1", npm: "@ai-sdk/openai" },
         },
         "gpt-6.1-terra": {
           id: "gpt-6.1-terra",
           providerID: "openai",
           api: { id: "gpt-6.1-terra", url: "https://api.openai.com/v1", npm: "@ai-sdk/openai" },
         },
         "gpt-6.2-astra": {
           id: "gpt-6.2-astra",
           providerID: "openai",
           api: { id: "gpt-6.2-astra", url: "https://api.openai.com/v1", npm: "@ai-sdk/openai" },
         },
         "gpt-6.2-sol": {
           id: "gpt-6.2-sol",
           providerID: "openai",
           api: { id: "gpt-6.2-sol", url: "https://api.openai.com/v1", npm: "@ai-sdk/openai" },
         },
         "gpt-6.3-orion": {
           id: "gpt-6.3-orion",
           providerID: "openai",
           api: { id: "gpt-6.3-orion", url: "https://api.openai.com/v1", npm: "@ai-sdk/openai" },
         },
         "gpt-7-sol": {
           id: "gpt-7-sol",
           providerID: "openai",
           api: { id: "gpt-7-sol", url: "https://api.openai.com/v1", npm: "@ai-sdk/openai" },
         },
       },
     } as never,
     {
       auth: {
         type: "oauth",
         refresh: "refresh",
         access: "access",
         expires: Date.now() + 60_000,
       } as never,
     },
   )

    expect(Object.keys(models)).toEqual([
      "gpt-6-astra",
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-6.1-sol",
      "gpt-6.1-terra",
      "gpt-6.2-astra",
      "gpt-6.2-sol",
      "gpt-6.3-orion",
      "gpt-7-sol",
    ])
 })

  // 261013 Red 真插件 + 本地 HTTP：辅助请求不得抢占主对话的首响应路由令牌。
  test("isolates sticky routing by thread, turn, agent and wire model", async () => {
    const scope = {
      sessionID: `ses_${crypto.randomUUID()}`,
      userID: "msg_first",
      agent: "redmind",
      modelID: "gpt-6.1-sol",
    }
    expect(codexTurnKey({ ...scope })).toBe(codexTurnKey(scope))
    const requests = [
      { scope: { ...scope, agent: "title" }, token: "title-route", expected: null },
      { scope, token: "main-route", expected: null },
      { scope, token: "ignored-later-route", expected: "main-route" },
      { scope: { ...scope, agent: "compaction" }, token: "summary-route", expected: null },
      { scope, token: "ignored-again", expected: "main-route" },
      { scope: { ...scope, userID: "msg_next" }, token: "next-turn-route", expected: null },
      { scope: { ...scope, modelID: "gpt-6-luna" }, token: "other-model-route", expected: null },
      { scope: { ...scope, sessionID: "ses_other" }, token: "other-thread-route", expected: null },
    ]
    const received: Array<string | null> = []
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        received.push(request.headers.get("x-codex-turn-state"))
        return new Response("{}", {
          headers: { "x-codex-turn-state": requests[received.length - 1]!.token },
        })
      },
    })
    const hooks = await CodexAuthPlugin({} as never, { codexApiEndpoint: server.url.href })
    const loaded = await hooks.auth!.loader!(
      async () => ({
        type: "oauth",
        access: "fixture-access",
        refresh: "fixture-refresh",
        expires: Date.now() + 60_000,
      }),
      {} as never,
    )
    for (const item of requests) {
      const response = await loaded.fetch!("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: { "x-redcode-turn": codexTurnKey(item.scope) },
        body: JSON.stringify({ model: item.scope.modelID, input: [] }),
      })
      await response.text()
    }
    expect(received).toEqual(requests.map((item) => item.expected))
    expect(codexTurnKey(scope)).toMatch(/^[0-9a-f]{64}$/)
  })

  test("derives routing hints from the final wire model and optional service tier without changing the body", async () => {
    const received: Array<{ body: string; hint: string | null }> = []
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        received.push({
          body: await request.text(),
          hint: request.headers.get("x-codex-routing-hint"),
        })
        return new Response("{}")
      },
    })
    const hooks = await CodexAuthPlugin({} as never, { codexApiEndpoint: server.url.href })
    const loaded = await hooks.auth!.loader!(
      async () => ({
        type: "oauth",
        access: "fixture-access",
        refresh: "fixture-refresh",
        expires: Date.now() + 60_000,
      }),
      {} as never,
    )
    const requests = [
      { body: JSON.stringify({ model: "gpt-6.1-sol", input: [] }), hint: "model=gpt-6.1-sol" },
      {
        body: JSON.stringify({ model: "gpt-6.1-sol", service_tier: "priority", input: [] }),
        hint: "model=gpt-6.1-sol;tier=priority",
      },
      { body: JSON.stringify({ model: "gpt-6-luna", service_tier: null, input: [] }), hint: "model=gpt-6-luna" },
      { body: "{invalid-json", hint: null },
    ]
    for (const item of requests) {
      const response = await loaded.fetch!("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: { "x-codex-routing-hint": "model=stale-model;tier=stale-tier" },
        body: item.body,
      })
      await response.text()
    }
    expect(received).toEqual(requests)
    const bytes = JSON.stringify({ model: "gpt-6.1-sol", service_tier: "default", input: [] })
    const response = await loaded.fetch!("https://api.openai.com/v1/responses", {
      method: "POST",
      body: new TextEncoder().encode(bytes),
    })
    await response.text()
    expect(received.at(-1)).toEqual({ body: bytes, hint: "model=gpt-6.1-sol;tier=default" })

    // Replace one request during the OAuth await. Both routing and the projected
    // history fingerprint must agree with an independent parse of the bytes sent.
    const dispatch = async (id: string, replace: boolean) => {
      const context = { sessionID: id, runtime: "ai-sdk" as const, modelKey: "test" }
      const observer = RequestEvidence.create(context)
      const value = { model: id, input: [{ role: "user", content: id }] }
      const init = { method: "POST", body: JSON.stringify(value) }
      const model = replace ? "changed" : id
      await RequestEvidence.withRequest(observer, async () => {
        const pending = RequestEvidence.withParsedBody(init, { text: init.body, value }, () =>
          loaded.fetch!("https://api.openai.com/v1/responses", init),
        )
        if (replace) init.body = JSON.stringify({ model, input: [{ role: "user", content: "new" }] })
        await (await pending).text()
        const actual = observer.capture(undefined)
        const fresh = RequestEvidence.create({ ...context, sessionID: id + "_fresh" }).capture(init.body)
        if (actual.status !== "captured" || fresh.status !== "captured") throw new Error("missing transport evidence")
        expect(actual.route).toMatchObject({ endpoint: "baseline", sessionHeaders: "baseline" })
        expect(actual.serialized).toEqual(fresh.serialized)
        expect(actual.wire).toEqual(fresh.wire)
        expect(actual.affinity).toEqual(fresh.affinity)
        expect(received).toContainEqual({ body: init.body, hint: "model=" + model })
      })
    }
    await Promise.all([dispatch("codex_a", false), dispatch("codex_b", true)])
  })

  test("a late refresh cannot supply the next account, persist credentials or send the old request", async () => {
    const expired = (accountId: string) => ({ type: "oauth" as const, accountId, refresh: accountId, access: "", expires: 0 })
    let auth = expired("A")
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const sends: string[] = []
    const writes: string[] = []
    using server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname === "/oauth/token") {
          const id = new URLSearchParams(await req.text()).get("refresh_token")!
          if (id === "A") {
            started.resolve()
            await release.promise
          }
          return Response.json({ access_token: "access-" + id, refresh_token: "next-" + id, expires_in: 600 })
        }
        sends.push(req.headers.get("chatgpt-account-id") + "/" + req.headers.get("authorization"))
        return new Response("{}")
      },
    })
    const hooks = await CodexAuthPlugin({
      client: { auth: { async set({ body }: { body: typeof auth }) {
        writes.push(body.accountId)
        auth = body
      } } },
    } as never, { issuer: server.url.origin, codexApiEndpoint: server.url.href })
    const loaded = await hooks.auth!.loader!(async () => auth, {} as never)
    const first = Promise.resolve(loaded.fetch!("https://api.openai.com/v1/responses")).then(() => "sent", () => "stopped")
    await started.promise
    auth = expired("B")
    const second = loaded.fetch!("https://api.openai.com/v1/responses")
    await Promise.resolve()
    release.resolve()
    await second
    expect(await first).toBe("stopped")
    expect(writes).toEqual(["B"])
    expect(sends).toEqual(["B/Bearer access-B"])
    expect(auth.refresh).toBe("next-B")
  })

  test("the same turn after switching accounts never reuses the previous routing header", async () => {
    let id = "a"
    const seen: (string | null)[] = []
    using server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch(req) {
        seen.push(req.headers.get("x-codex-turn-state"))
        return new Response("{}", { headers: { "x-codex-turn-state": "route-" + id } })
      },
    })
    const hooks = await CodexAuthPlugin({} as never, { codexApiEndpoint: server.url.href })
    const loaded = await hooks.auth!.loader!(async () => ({
      type: "oauth", accountId: id, access: "access-" + id, refresh: id, expires: Date.now() + 600_000,
    }), {} as never)
    const send = () => loaded.fetch!("https://api.openai.com/v1/responses", {
      headers: { "x-redcode-turn": "account-test", "x-codex-turn-state": "stale" },
    })
    await send()
    await send()
    id = "b"
    await send()
    await send()
    expect(seen).toEqual([null, "route-a", null, "route-b"])
  })

  test("deduplicates concurrent Codex token refreshes", async () => {
    let auth = {
      type: "oauth" as const,
      refresh: "refresh-old",
      access: "",
      expires: 0,
    }
    const authUpdates: Array<{
      body: { refresh: string; access: string; expires: number; accountId?: string }
    }> = []
    let resolveRefresh: (() => void) | undefined
    const refreshReady = new Promise<void>((resolve) => {
      resolveRefresh = resolve
    })
    let refreshRequests = 0
    const apiRequests: { authorization: string | null; accountId: string | null }[] = []

    using server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === "/oauth/token") {
          expect(await request.text()).toContain("refresh_token=refresh-old")
          refreshRequests += 1
          await refreshReady
          return Response.json({
            id_token: createTestJwt({ chatgpt_account_id: "acc-123" }),
            access_token: "access-new",
            refresh_token: "refresh-new",
            expires_in: 3600,
          })
        }

        if (url.pathname === "/backend-api/codex/responses") {
          apiRequests.push({
            authorization: request.headers.get("authorization"),
            accountId: request.headers.get("ChatGPT-Account-Id"),
          })
          return new Response("{}", { status: 200 })
        }

        return new Response("unexpected request", { status: 500 })
      },
    })

    const hooks = await CodexAuthPlugin(
      {
        client: {
          auth: {
            async set(input: { body: { refresh: string; access: string; expires: number; accountId?: string } }) {
              authUpdates.push(input)
              auth = {
                type: "oauth",
                refresh: input.body.refresh,
                access: input.body.access,
                expires: input.body.expires,
                ...(input.body.accountId && { accountId: input.body.accountId }),
              }
            },
          },
        } as never,
        project: {} as never,
        directory: "",
        worktree: "",
        experimental_workspace: {
          register() {},
        },
        serverUrl: new URL("https://example.com"),
        $: {} as never,
      },
      {
        issuer: server.url.origin,
        codexApiEndpoint: new URL("/backend-api/codex/responses", server.url).toString(),
      },
    )
    const loaded = await hooks.auth!.loader!(async () => auth as never, {} as never)

    const first = loaded.fetch!("https://api.openai.com/v1/responses")
    const second = loaded.fetch!("https://api.openai.com/v1/responses")

    await waitFor(() => refreshRequests === 1)
    expect(apiRequests).toHaveLength(0)

    resolveRefresh!()
    await Promise.all([first, second])

    expect(refreshRequests).toBe(1)
    expect(authUpdates).toHaveLength(1)
    expect(authUpdates[0]?.body.refresh).toBe("refresh-new")
    expect(authUpdates[0]?.body.access).toBe("access-new")
    expect(authUpdates[0]?.body.accountId).toBe("acc-123")
    expect(apiRequests).toEqual([
      { authorization: "Bearer access-new", accountId: "acc-123" },
      { authorization: "Bearer access-new", accountId: "acc-123" },
    ])
  })

  // 261127 Red 生图不是 LLM Responses 请求：官方 images 目标 + OAuth 凭据，
  // 但不带当前对话的 turn/routing 头（也就不进文本请求证据链）。
  test("image hook targets the official codex images endpoint with oauth headers and no LLM turn state", async () => {
    const seen: Array<{
      path: string
      authorization: string | null
      accountId: string | null
      turn: string | null
      turnState: string | null
      route: string | null
      body: Record<string, unknown>
    }> = []
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url)
        seen.push({
          path: url.pathname,
          authorization: request.headers.get("authorization"),
          accountId: request.headers.get("ChatGPT-Account-Id"),
          turn: request.headers.get("x-redcode-turn"),
          turnState: request.headers.get("x-codex-turn-state"),
          route: request.headers.get("x-codex-routing-hint"),
          body: (await request.json()) as Record<string, unknown>,
        })
        return Response.json({ data: [{ b64_json: Buffer.from(IMAGE_PNG).toString("base64") }] })
      },
    })
    const hooks = await CodexAuthPlugin({} as never, {
      codexImageBaseURL: new URL("/backend-api/codex", server.url).toString(),
    })
    expect(hooks.auth!.image!.defaultModel).toBe("gpt-image-2")

    const result = await hooks.auth!.image!.generate(
      {
        model: "gpt-image-2", prompt: "a cat", size: "1024x1024",
        background: "transparent", output_format: "webp", signal: new AbortController().signal,
      },
      async () => ({
        type: "oauth",
        refresh: "refresh",
        access: "access-image",
        expires: Date.now() + 60_000,
        accountId: "acc-image",
      }),
    )

    expect(result.mime).toBe("image/png")
    expect(new Uint8Array(result.bytes)).toEqual(IMAGE_PNG)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toEqual({
      path: "/backend-api/codex/images/generations",
      authorization: "Bearer access-image",
      accountId: "acc-image",
      turn: null,
      turnState: null,
      route: null,
      body: { model: "gpt-image-2", prompt: "a cat", size: "1024x1024", quality: "auto", background: "transparent" },
    })
  })

  test("image hook refreshes expired oauth credentials before sending", async () => {
    let auth: {
      type: "oauth"
      refresh: string
      access: string
      expires: number
      accountId?: string
    } = {
      type: "oauth",
      refresh: "refresh-old",
      access: "",
      expires: 0,
      accountId: "acc-old",
    }
    const authUpdates: Array<{ body: { refresh: string; access: string; expires: number; accountId?: string } }> = []
    const imageHeaders: Array<{ authorization: string | null; accountId: string | null }> = []
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === "/oauth/token") {
          expect(await request.text()).toContain("refresh_token=refresh-old")
          return Response.json({
            id_token: createTestJwt({ chatgpt_account_id: "acc-new" }),
            access_token: "access-new",
            refresh_token: "refresh-new",
            expires_in: 3600,
          })
        }
        if (url.pathname === "/backend-api/codex/images/generations") {
          imageHeaders.push({
            authorization: request.headers.get("authorization"),
            accountId: request.headers.get("ChatGPT-Account-Id"),
          })
          return Response.json({ data: [{ b64_json: Buffer.from(IMAGE_PNG).toString("base64") }] })
        }
        return new Response("unexpected request", { status: 500 })
      },
    })
    const hooks = await CodexAuthPlugin(
      {
        client: {
          auth: {
            async set(input: { body: { refresh: string; access: string; expires: number; accountId?: string } }) {
              authUpdates.push(input)
              auth = {
                type: "oauth",
                refresh: input.body.refresh,
                access: input.body.access,
                expires: input.body.expires,
                ...(input.body.accountId && { accountId: input.body.accountId }),
              }
            },
          },
        } as never,
        project: {} as never,
        directory: "",
        worktree: "",
        experimental_workspace: { register() {} },
        serverUrl: new URL("https://example.com"),
        $: {} as never,
      },
      {
        issuer: server.url.origin,
        codexImageBaseURL: new URL("/backend-api/codex", server.url).toString(),
      },
    )

    const result = await hooks.auth!.image!.generate(
      { model: "gpt-image-2", prompt: "a cat", signal: new AbortController().signal },
      async () => auth,
    )

    expect(result.mime).toBe("image/png")
    expect(authUpdates).toHaveLength(1)
    expect(authUpdates[0]?.body.refresh).toBe("refresh-new")
    expect(authUpdates[0]?.body.access).toBe("access-new")
    expect(authUpdates[0]?.body.accountId).toBe("acc-new")
    expect(imageHeaders).toEqual([{ authorization: "Bearer access-new", accountId: "acc-new" }])
  })

  test("image hook fails closed without sending when auth is no longer oauth", async () => {
    let requests = 0
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        requests += 1
        return Response.json({})
      },
    })
    const hooks = await CodexAuthPlugin({} as never, {
      codexImageBaseURL: new URL("/backend-api/codex", server.url).toString(),
    })

    await expect(
      hooks.auth!.image!.generate(
        { model: "gpt-image-2", prompt: "a cat", signal: new AbortController().signal },
        async () => ({ type: "api", key: "swapped-key" }),
      ),
    ).rejects.toThrow(/requires an active OAuth login/)
    expect(requests).toBe(0)
  })
})

async function waitFor(predicate: () => boolean) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > 1_000) throw new Error("timed out waiting for condition")
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}
