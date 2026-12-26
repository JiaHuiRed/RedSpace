import { expect, test } from "bun:test"
import type { Hooks } from "@redcode-ai/plugin"
import { CodexAuthPlugin } from "../../src/plugin/codex"
import { DigitalOceanAuthPlugin } from "../../src/plugin/digitalocean"
import { XaiAuthPlugin } from "../../src/plugin/xai"

async function authorize(hooks: Hooks) {
  const method = hooks.auth!.methods[0]!
  if (method.type !== "oauth") throw new Error("Expected browser login")
  const login = await method.authorize()
  if (login.method !== "auto") throw new Error("Expected loopback callback")
  const params = new URL(login.url).searchParams
  const url = new URL(params.get("redirect_uri")!)
  url.hostname = "127.0.0.1"
  url.searchParams.set("state", params.get("state")!)
  return { url, callback: login.callback }
}

test("Codex replaces a pending login without letting the old browser tab consume its successor", async () => {
  const hooks = await CodexAuthPlugin({} as never)
  const first = await authorize(hooks)
  const old = first.callback().catch((error: Error) => error.message)
  const next = await authorize(hooks)
  first.url.searchParams.set("error", "access_denied")
  expect((await fetch(first.url)).status).toBe(400)
  next.url.searchParams.set("error", "access_denied")
  expect((await fetch(next.url)).status).toBe(200)
  await expect(next.callback()).rejects.toThrow("access_denied")
  expect(await old).toContain("Superseded")
})

test("xAI keeps the replacement listener open after the first callback finishes", async () => {
  using issuer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => Response.json({ access_token: "new", refresh_token: "rt" }),
  })
  const hooks = await XaiAuthPlugin({} as never, { tokenUrl: issuer.url.href })
  const first = await authorize(hooks)
  const old = first.callback()
  const next = await authorize(hooks)
  expect(await old).toEqual({ type: "failed" })
  const origin = "https://auth.x.ai"
  const cors = await fetch(next.url, { method: "OPTIONS", headers: { origin } })
  expect(cors.headers.get("access-control-allow-origin")).toBe(origin)
  next.url.searchParams.set("code", "new-code")
  expect((await fetch(next.url)).status).toBe(200)
  expect(await next.callback()).toMatchObject({ type: "success", access: "new" })
})

test("DigitalOcean ignores a late denial from the previous login", async () => {
  const hooks = await DigitalOceanAuthPlugin({} as never)
  const first = await authorize(hooks)
  const next = await authorize(hooks)
  const deny = (url: URL) =>
    fetch(new URL("/auth/token", url), {
      method: "POST",
      body: JSON.stringify({ state: url.searchParams.get("state"), error: "access_denied" }),
    })
  expect((await deny(first.url)).status).toBe(400)
  expect((await deny(next.url)).status).toBe(200)
  expect(await first.callback()).toEqual({ type: "failed" })
  expect(await next.callback()).toEqual({ type: "failed" })
})

function codexIssuer() {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === "/api/accounts/deviceauth/usercode")
        return Response.json({ device_auth_id: "device", user_code: "test-code", interval: "1" })
      if (url.pathname === "/api/accounts/deviceauth/token")
        return Response.json({ authorization_code: "headless", code_verifier: "device-verifier" })
      if (url.pathname !== "/oauth/token") return new Response(null, { status: 404 })
      const params = new URLSearchParams(await req.text())
      const code = params.get("code")
      const device = code === "headless"
      const redirect = device ? url.origin + "/deviceauth/callback" : "http://localhost:1455/auth/callback"
      const verifier = params.get("code_verifier")
      if (params.get("redirect_uri") !== redirect || (device ? verifier !== "device-verifier" : !verifier))
        return new Response(null, { status: 400 })
      return Response.json({ access_token: code, refresh_token: "refresh", expires_in: 3600 })
    },
  })
}

async function completeBrowserLogin(hooks: Hooks) {
  const login = await authorize(hooks)
  login.url.searchParams.set("code", "browser")
  const ok = await fetch(login.url)
  expect(ok.status).toBe(200)
  expect(await ok.text()).toContain("Authorization Successful")
  expect(await login.callback()).toMatchObject({ type: "success", access: "browser", refresh: "refresh" })
}

test("oauth callback validates state first, escapes error HTML, and keeps normal flows intact", async () => {
  using issuer = codexIssuer()
  const hooks = await CodexAuthPlugin({} as never, { issuer: issuer.url.origin })
  const first = await authorize(hooks)
  const payload = "</div><script>alert(1)</script>"
  first.url.searchParams.set("error", "server_error")
  first.url.searchParams.set("error_description", payload)
  const forged = new URL(first.url)
  forged.searchParams.set("state", "forged")
  const rejected = await fetch(forged)
  expect(rejected.status).toBe(400)
  const html = await rejected.text()
  expect(html).toContain("Invalid state - potential CSRF attack")
  expect(html).not.toContain("alert(1)")
  forged.search = "?code=x&state=forged"
  expect((await fetch(forged)).status).toBe(400)

  const denied = await fetch(first.url)
  expect(denied.status).toBe(200)
  const error = await denied.text()
  expect(error).toContain("&lt;script&gt;")
  expect(error).not.toContain("<script>alert(1)</script>")
  await expect(first.callback()).rejects.toThrow(new Error(payload))

  const second = await authorize(hooks)
  const cancel = await fetch(new URL("/cancel", second.url))
  expect(await cancel.text()).toContain("Login cancelled")
  await expect(second.callback()).rejects.toThrow("Login cancelled")
  await completeBrowserLogin(hooks)
}, 5000)

test("oauth server listen failure clears the stale reference so a retry can bind", async () => {
  using issuer = codexIssuer()
  const hooks = await CodexAuthPlugin({} as never, { issuer: issuer.url.origin })
  const blocker = Bun.serve({ hostname: "127.0.0.1", port: 1455, fetch: () => new Response("busy") })
  try {
    await expect(authorize(hooks)).rejects.toThrow()
  } finally {
    await blocker.stop(true)
  }
  await completeBrowserLogin(hooks)
})

test("Codex device sign-in exchanges the device verifier and uses its own redirect", async () => {
  using issuer = codexIssuer()
  const hooks = await CodexAuthPlugin({} as never, { issuer: issuer.url.origin })
  const method = hooks.auth!.methods[1]!
  if (method.type !== "oauth") throw new Error("Expected device login")
  const login = await method.authorize()
  if (login.method !== "auto") throw new Error("Expected automatic polling")
  expect(login.url).toBe(issuer.url.origin + "/codex/device")
  expect(await login.callback()).toMatchObject({ type: "success", access: "headless", refresh: "refresh" })
})
