// 设置的供应商页：连接从供应商目录进入 OAuth 流程，行尾按来源断开。
import { expect, test } from "@playwright/test"
import { json, mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

test.use({ trace: "off" })

const PORT = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
const api = (path: string) => (url: URL) => url.port === PORT && url.pathname === path

type Call = { method: string; path: string; body?: unknown }

test("connecting a provider walks the OAuth flow once and disconnecting follows the row's source", async ({
  page,
}) => {
  const calls: Call[] = []
  const connected = new Set<string>()
  let config: { provider: Record<string, unknown>; disabled_providers: string[] } = {
    provider: { zhipu: { npm: "@ai-sdk/openai-compatible", models: { "glm-smoke": { name: "GLM" } } } },
    disabled_providers: [],
  }
  const withPath = (path: string) => calls.filter((call) => call.path === path)

  await mockRedCodeServer(page, {
    provider: fixture.provider,
    directory: fixture.directory,
    project: fixture.project,
    sessions: fixture.sessions,
    pageMessages: () => ({ items: [] }),
  })
  // 连接浮层的目录只列还没连接的供应商。
  await page.route(api("/provider"), (route) =>
    json(route, {
      all: [...fixture.provider.all, { id: "anthropic", name: "Anthropic", models: {} }],
      connected: ["redcode", ...connected],
      default: fixture.provider.default,
    }),
  )
  // 已连接列表随连接与断开变化；写进 disabled_providers 的行不再出现。
  await page.route(api("/config/providers"), (route) =>
    json(route, {
      providers: [
        ...fixture.provider.all,
        { id: "env-provider", name: "Env Provider", models: { "env-model": {} }, source: "env" },
        ...(config.disabled_providers.includes("zhipu")
          ? []
          : [{ id: "zhipu", name: "Z.ai", models: { "glm-smoke": {} }, source: "custom" }]),
        ...(connected.has("anthropic")
          ? [{ id: "anthropic", name: "Anthropic", models: { "claude-smoke": {} }, source: "api" }]
          : []),
      ],
      default: fixture.provider.default,
    }),
  )
  await page.route(api("/global/config"), async (route) => {
    if (route.request().method() === "GET") return json(route, config)
    // SDK 的 {config} 会被映射成请求体本身。
    const body = route.request().postDataJSON() as Pick<typeof config, "disabled_providers">
    calls.push({ method: route.request().method(), path: "/global/config", body })
    config = { ...config, disabled_providers: body.disabled_providers ?? config.disabled_providers }
    return json(route, config)
  })
  await page.route(api("/provider/auth"), (route) =>
    json(route, {
      anthropic: [
        {
          type: "oauth",
          label: "Claude Pro",
          prompts: [
            {
              type: "select",
              key: "tier",
              message: "Plan",
              options: [
                { value: "pro", label: "Pro" },
                { value: "max", label: "Max" },
              ],
            },
          ],
        },
        { type: "api", label: "API key" },
      ],
    }),
  )
  await page.route(api("/provider/anthropic/oauth/authorize"), (route) => {
    calls.push({ method: "POST", path: "/oauth/authorize", body: route.request().postDataJSON() })
    return json(route, { url: "https://example.test/oauth", method: "code", instructions: "Paste the code" })
  })
  await page.route(api("/provider/anthropic/oauth/callback"), (route) => {
    const body = route.request().postDataJSON() as { method: number; code?: string }
    calls.push({ method: "POST", path: "/oauth/callback", body })
    // 错误的验证码由服务端拒绝；界面留在这一步，不重建实例。
    if (body.code !== "SMOKE-CODE") return json(route, { message: "invalid code" }, 400)
    connected.add("anthropic")
    return json(route, {})
  })
  await page.route(api("/global/dispose"), (route) => {
    calls.push({ method: route.request().method(), path: "/global/dispose" })
    return json(route, {})
  })
  await page.route(api("/auth/anthropic"), (route) => {
    calls.push({ method: route.request().method(), path: "/auth/anthropic" })
    connected.delete("anthropic")
    return json(route, {})
  })

  await page.goto(`/v2.html#code/${fixture.project.id}`)
  await page.locator('[data-action="open-settings"]').click()
  const settings = page.locator(".gui-v2-settings")
  await settings.locator('[data-section="providers"]').click()
  const section = settings.locator('[data-slot="settings-providers"]')
  // 环境变量给的凭据没有面向用户的移除入口。
  await expect(section.locator('[data-provider-id="env-provider"]')).toBeVisible()
  await expect(section.locator('[data-provider-id="env-provider"] [data-action="disconnect-provider"]')).toHaveCount(0)
  await expect(section.locator('[data-provider-id="anthropic"]')).toHaveCount(0)

  const add = section.locator('[data-action="add-provider"]')
  await add.click()
  const editor = section.locator(".gui-v2-settings-provider-form")
  const fields = editor.locator('input[type="text"]')
  const secret = editor.locator('input[type="password"]').first()
  await fields.nth(0).fill("test-draft")
  await fields.nth(1).fill("My display name")
  await secret.fill("disposable-test-key")
  await settings.locator('[data-section="models"]').click()
  await expect(editor).toHaveCount(0)
  await settings.locator('[data-section="providers"]').click()
  await expect(fields.nth(0)).toHaveValue("test-draft")
  await expect(fields.nth(1)).toHaveValue("My display name")
  await expect(secret).toHaveValue("")
  const cancel = editor.locator('.gui-v2-settings-actions button[type="button"]')
  await cancel.click()
  await add.click()
  await expect(fields.nth(0)).toHaveValue("")
  await cancel.click()
  await section.locator('[data-action="connect-provider"]').click()
  const overlay = settings.locator('[data-slot="settings-provider-connect"]')
  await overlay.locator('[data-provider-id="anthropic"] [data-action="connect-provider-option"]').click()
  // 两种认证方式：选 OAuth，再回答它的问题；答案随 authorize 一起提交。
  await overlay.locator('[data-action="oauth-method"][data-method="0"]').click()
  await overlay.locator('[data-action="oauth-prompt-option"][data-value="pro"]').click()
  const code = overlay.locator('form input[type="text"]')
  await expect(code).toBeVisible()
  await code.fill("WRONG")
  await overlay.locator('[data-action="oauth-submit-code"]').click()
  await expect(overlay.locator('form [role="alert"]')).toBeVisible()
  await expect(code).toBeVisible()
  expect(withPath("/global/dispose")).toHaveLength(0)

  await code.fill("SMOKE-CODE")
  await overlay.locator('[data-action="oauth-submit-code"]').click()
  // 成功后浮层收起、新行出现，运行中的实例只重建一次。
  await expect(overlay).toHaveCount(0)
  // 提示由父页在回调里写入；浮层卸载打断回调时它不会出现，列表也不会重读。
  await expect(section.locator('[data-tone="ok"][role="status"]')).toContainText("Anthropic")
  const row = section.locator('[data-provider-id="anthropic"]')
  await expect(row).toBeVisible()
  expect(withPath("/oauth/authorize").map((call) => call.body)).toEqual([{ method: 0, inputs: { tier: "pro" } }])
  expect(withPath("/oauth/callback").map((call) => call.body)).toEqual([
    { method: 0, code: "WRONG" },
    { method: 0, code: "SMOKE-CODE" },
  ])
  expect(withPath("/global/dispose")).toHaveLength(1)

  // 纯凭据的行：移除认证并重建实例，不碰配置。
  await row.locator('[data-action="disconnect-provider"]').click()
  await expect(row).toHaveCount(0)
  await expect.poll(() => withPath("/global/dispose").length).toBe(2)
  expect(withPath("/auth/anthropic").map((call) => call.method)).toEqual(["DELETE"])
  expect(withPath("/global/config")).toHaveLength(0)

  // 配置里声明的行：只写 disabled_providers，不动凭据也不重建。
  const declared = section.locator('[data-provider-id="zhipu"]')
  await declared.locator('[data-action="disconnect-provider"]').click()
  await expect(declared).toHaveCount(0)
  expect(withPath("/global/config")).toHaveLength(1)
  expect(withPath("/global/config")[0]!.body).toEqual({ disabled_providers: ["zhipu"] })
  expect(withPath("/global/dispose")).toHaveLength(2)
  expect(withPath("/auth/zhipu")).toHaveLength(0)
})
