// 设置的工程页：agents、permissions、MCP 都从 /global/config 读写。
import { expect, test } from "@playwright/test"
import { json, mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test.use({ trace: "off" })

const PORT = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"

type Call = { method: string; path: string; body?: unknown }

test("the code settings page lists agents, edits permissions and toggles MCP", async ({ page }) => {
  const calls: Call[] = []
  let config = {
    default_agent: "build",
    permission: { edit: "ask", bash: { "*": "deny", "git *": "allow" } },
    mcp: {
      "ctx-local": {
        type: "local",
        enabled: true,
        command: ["node", "server.js"],
        environment: { LOCAL_ONLY: "placeholder" },
      },
    },
  }

  await mockRedCodeServer(page, {
    provider: fixture.provider,
    directory: fixture.directory,
    project: fixture.project,
    sessions: fixture.sessions,
    pageMessages: () => ({ items: [] }),
  })
  await page.route(
    (url) => url.port === PORT && url.pathname === "/global/config",
    async (route) => {
      const method = route.request().method()
      if (method === "GET") return json(route, config)
      // SDK 的 {config} 会被映射成请求体本身。
      const body = route.request().postDataJSON() as typeof config
      calls.push({ method, path: "/global/config", body })
      config = {
        ...config,
        default_agent: body.default_agent ?? config.default_agent,
        permission: { ...config.permission, ...body.permission },
        mcp: { "ctx-local": { ...config.mcp["ctx-local"], ...body.mcp?.["ctx-local"] } },
      }
      return json(route, config)
    },
  )
  await page.route(
    (url) => url.port === PORT && url.pathname === "/agent",
    (route) =>
      json(route, [
        { name: "build", displayName: "Build", description: "Default coding agent" },
        { name: "plan", displayName: "Plan", description: "Read-only planning", mode: "primary" },
        { name: "child", mode: "subagent" },
        { name: "hidden", mode: "primary", hidden: true },
      ]),
  )

  await page.goto(`/v2.html#code/${fixture.project.id}`)
  await page.locator('[data-action="open-settings"]').click()
  await page.locator('[data-section="code"]').click()

  const section = page.locator('[data-slot="settings-code"]')
  await expect(section).toBeVisible()
  await expect(section.locator('[data-agent="build"]')).toContainText("Build")
  await expect(section.locator('[data-agent="build"]')).toContainText("Default")

  await expect(section.locator('[data-agent="child"] [data-action="set-default-agent"]')).toHaveCount(0)
  await expect(section.locator('[data-agent="hidden"] [data-action="set-default-agent"]')).toHaveCount(0)

  await expect(section.locator('[data-permission="bash"] select')).toHaveValue("custom")
  await expect(section.locator('[data-permission="webfetch"] select')).toHaveValue("inherit")

  // 权限：把文件编辑改成拒绝，写入的是配置对象。
  await section.locator('[data-permission="edit"] select').selectOption("deny")
  await expect.poll(() => calls.length).toBe(1)
  expect(calls[0]!.body).toEqual({ permission: { edit: "deny" } })

  // MCP：切换启用状态。状态文案随语言变化，这里只认请求结果。
  const toggle = section.locator('[data-mcp="ctx-local"] [data-action="toggle-mcp"]')
  await expect(toggle).toBeVisible()
  await toggle.click()
  await expect.poll(() => calls.length).toBe(2)
  expect(calls[1]!.body).toEqual({ mcp: { "ctx-local": { enabled: false } } })

  // 默认 agent 换成 plan。
  await section.locator('[data-agent="plan"] [data-action="set-default-agent"]').click()
  await expect.poll(() => calls.length).toBe(3)
  expect(calls[2]!.body).toEqual({ default_agent: "plan" })
})

test("MCP connect and disconnect act on the current directory and trust only the reported status", async ({
  page,
}) => {
  const actions: { path: string; directory: string | null }[] = []
  const reads: Array<string | null> = []
  let status: Record<string, { status: string; error?: string }> = {
    "ctx-local": { status: "failed", error: "spawn EADDRINUSE" },
  }
  await mockRedCodeServer(page, {
    provider: fixture.provider,
    directory: fixture.directory,
    project: fixture.project,
    sessions: fixture.sessions,
    pageMessages: () => ({ items: [] }),
  })
  await page.route(
    (url) => url.port === PORT && url.pathname === "/global/config",
    (route) =>
      json(route, { mcp: { "ctx-local": { type: "local", enabled: true, command: ["node", "server.js"] } } }),
  )
  await page.route(
    (url) => url.port === PORT && url.pathname === "/mcp",
    (route) => {
      reads.push(new URL(route.request().url()).searchParams.get("directory"))
      return json(route, status)
    },
  )
  for (const action of ["connect", "disconnect"]) {
    await page.route(
      (url) => url.port === PORT && url.pathname === `/mcp/ctx-local/${action}`,
      (route) => {
        actions.push({ path: action, directory: new URL(route.request().url()).searchParams.get("directory") })
        // 操作返回成功不代表连上；界面只认之后读到的 status。
        status = { "ctx-local": { status: action === "connect" ? "connected" : "disabled" } }
        return json(route, true)
      },
    )
  }

  await page.goto(`/v2.html#code/${fixture.project.id}`)
  await page.locator('[data-action="open-settings"]').click()
  await page.locator('[data-section="code"]').click()
  const row = page.locator('[data-slot="settings-code"] [data-mcp="ctx-local"]')
  await expect(row).toHaveAttribute("data-mcp-status", "failed")
  await expect(row).toContainText("spawn EADDRINUSE")

  await row.locator('[data-action="connect-mcp"]').click()
  await expect(row).toHaveAttribute("data-mcp-status", "connected")
  await row.locator('[data-action="disconnect-mcp"]').click()
  await expect(row).toHaveAttribute("data-mcp-status", "disabled")

  // 状态读取和两次操作都带着外壳当前的目录，不落到服务端默认实例。
  expect(reads.length).toBeGreaterThanOrEqual(3)
  expect(reads.every((directory) => directory === fixture.directory)).toBe(true)
  expect(actions).toEqual([
    { path: "connect", directory: fixture.directory },
    { path: "disconnect", directory: fixture.directory },
  ])
})

test("commands can be added and removed from the keys page", async ({ page }) => {
  const calls: Call[] = []
  let config: { default_agent: string; command: Record<string, { template: string; description?: string }> } = {
    default_agent: "build",
    command: {
      review: { template: "Review $ARGUMENTS and list the risks", description: "Risk review" },
    },
  }

  await mockRedCodeServer(page, {
    provider: fixture.provider,
    directory: fixture.directory,
    project: fixture.project,
    sessions: fixture.sessions,
    pageMessages: () => ({ items: [] }),
  })
  await page.route(
    (url) => url.port === PORT && url.pathname === "/global/config",
    async (route) => {
      const method = route.request().method()
      if (method === "GET") return json(route, config)
      const body = route.request().postDataJSON() as typeof config & Record<string, unknown>
      calls.push({ method, path: "/global/config", body })
      for (const [name, entry] of Object.entries(body.command ?? {})) {
        if (entry.template) config.command[name] = entry
        else delete config.command[name]
      }
      return json(route, config)
    },
  )
  await page.route(
    (url) => url.port === PORT && url.pathname === "/agent",
    (route) => json(route, []),
  )

  await page.goto(`/v2.html#code/${fixture.project.id}`)
  await page.locator('[data-action="open-settings"]').click()
  await page.locator('[data-section="keys"]').click()

  const section = page.locator('[data-slot="settings-keys"]')
  await expect(section).toBeVisible()
  await expect(section).toContainText("/review")
  await expect(section.locator("kbd").first()).toBeVisible()

  // 删除自定义命令。
  await section.locator('[data-action="command-remove"]').click()
  await expect.poll(() => calls.length).toBe(1)
  expect(calls[0]!.body).toEqual({ command: { review: { template: "" } } })
  await expect(section).not.toContainText("/review")

  // 新增一条。
  await section.locator('[data-action="command-add"]').click()
  const form = section.locator('[data-slot="command-form"]')
  await form.locator("input[aria-label]").first().fill("ship")
  await form.locator("input[aria-label]").nth(1).fill("Ship $ARGUMENTS")
  await section.locator('[data-action="command-save"]').click()
  await expect.poll(() => calls.length).toBe(2)
  const saved = (calls[1]!.body as { command: Record<string, { template: string }> }).command
  expect(saved.ship!.template).toBe("Ship $ARGUMENTS")
})

test("shortcut remapping preserves the draft, rejects conflicts, and survives reload", async ({ page }) => {
  await page.addInitScript(() => {
    if (localStorage.getItem("settings.v3")) return
    localStorage.setItem("settings.v3", JSON.stringify({ keybinds: { "terminal.toggle": "alt+8" } }))
  })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  const editor = page.locator('main textarea[data-slot="draft"]')
  const dialog = page.getByRole("dialog", { name: "Settings" })
  const openKeys = async () => {
    await page.locator('[data-action="open-settings"]').click()
    await dialog.locator('[data-section="keys"]').click()
  }
  const search = page.locator('[data-slot="island-search"]')
  const row = dialog.locator('[data-keybind="v2.session.search"]')
  const edit = row.locator('[data-action="shortcut-record"]')
  const modified = "Alt+7"

  await editor.fill("Keep this draft")
  await openKeys()
  await edit.click()
  await edit.press("Alt+8")
  await expect(dialog.locator('[data-slot="shortcut-error"]')).toContainText("Toggle terminal")
  await edit.press("ControlOrMeta+c")
  await expect(dialog.locator('[data-slot="shortcut-error"]')).toContainText("reserved")
  await edit.press("Escape")
  await expect(edit).toBeFocused()
  await expect(edit).toHaveAttribute("aria-pressed", "false")

  await edit.press("Enter")
  await edit.press(modified)
  await expect(edit).toContainText(/Alt.*7|⌥.*7/)
  await page.keyboard.press("Escape")

  await editor.focus()
  await page.keyboard.press("ControlOrMeta+k")
  await expect(search).toHaveCount(0)
  await page.keyboard.press(modified)
  await expect(search).toBeFocused()
  await expect(search).toHaveAttribute("aria-keyshortcuts", modified)
  await page.keyboard.press("Escape")
  await expect(editor).toBeFocused()
  await expect(editor).toHaveValue("Keep this draft")

  await page.reload()
  await expect(editor).toHaveValue("Keep this draft")
  await editor.focus()
  await page.keyboard.press(modified)
  await expect(search).toBeFocused()
  await page.keyboard.press("Escape")

  await openKeys()
  await edit.click()
  await edit.press("Delete")
  await expect(edit).toContainText("Unassigned")

  const reset = row.locator('[data-action="shortcut-reset"]')
  await reset.click()
  await expect(edit).toBeFocused()
  await expect(reset).toBeDisabled()
  await page.keyboard.press("Escape")
  await page.keyboard.press("ControlOrMeta+k")
  await expect(search).toBeFocused()
})

test("subagent light and strong models are saved as a pair and can be reset", async ({ page }) => {
  const provider = structuredClone(fixture.provider)
  const models = provider.all[0]!.models
  const original = models["claude-opus-4-6"]!
  models.luna = { ...original, id: "luna", name: "Luna" }
  models.terra = { ...original, id: "terra", name: "Terra" }
  const id = provider.all[0]!.id
  const calls: unknown[] = []
  let config: object = {}
  await mockRedCodeServer(page, { ...fixture, provider, pageMessages })
  await page.route((url) => url.port === PORT && url.pathname === "/global/config", async (route) => {
    if (route.request().method() === "GET") return json(route, config)
    const patch = route.request().postDataJSON()
    calls.push(patch)
    config = { ...config, ...patch }
    return json(route, config)
  })
  await page.goto(`/v2.html#code/${fixture.project.id}`)
  await page.locator('[data-action="open-settings"]').click()
  await page.locator('[data-section="code"]').click()
  const panel = page.locator('[data-group="subagent-model-tiers"]')
  const light = panel.locator('[data-subagent-tier="execute-light"] select')
  const strong = panel.locator('[data-subagent-tier="execute-strong"] select')
  const save = panel.locator('[data-action="save-subagent-models-execute"]')
  const hint = panel.locator('[data-tier-role="execute"] .gui-v2-settings-row-hint')
  await expect(save).toBeDisabled()
  await light.selectOption(`${id}/luna`)
  await expect(save).toBeDisabled()
  await strong.selectOption(`${id}/luna`)
  await expect(save).toBeDisabled()
  await expect(hint).toBeVisible()
  await strong.selectOption(`${id}/terra`)
  await expect(hint).toContainText(/provider|供应商|プロバイダー/)
  await save.click()
  await expect(save).toBeDisabled()
  await expect(light).toHaveValue(`${id}/luna`)
  await expect(strong).toHaveValue(`${id}/terra`)
  expect(calls[0]).toEqual({ subagent_models: { execute: { light: `${id}/luna`, strong: `${id}/terra` } } })
  await panel.locator('[data-action="reset-subagent-models-execute"]').click()
  expect(calls[1]).toEqual({ subagent_models: { execute: "inherit" } })
  await expect(light).toHaveValue("")
  await expect(strong).toHaveValue("")
  await expect(hint).toHaveCount(0)
})

test("tier settings use connected visible models and retain unavailable saved IDs", async ({ page }) => {
  const provider = structuredClone(fixture.provider)
  const current = provider.all[0]!
  const model = current.models["claude-opus-4-6"]!
  const saved = { light: "offline/light", strong: `${current.id}/claude-opus-4-6` }
  const other = { ...current, id: "other", models: { "org/luna": { ...model, id: "org/luna" } } }
  await mockRedCodeServer(page, { ...fixture, provider, pageMessages })
  await page.route((url) => url.port === PORT && url.pathname === "/global/config", (route) =>
    json(route, { subagent_models: { explore: saved } }),
  )
  await page.addInitScript((providerID) => {
    localStorage.setItem("RedCode.global.dat:model", JSON.stringify({
      user: [{ providerID, modelID: "hidden", visibility: "hide" }],
    }))
  }, current.id)
  await page.goto(`/v2.html#code/${fixture.project.id}`)
  await page.locator('[data-action="open-settings"]').click()
  const models = { ...current.models, hidden: { ...model, id: "hidden" } }
  await page.route((url) => url.port === PORT && url.pathname === "/config/providers", (route) =>
    json(route, { providers: [{ ...current, models }, other], default: {} }),
  )
  await page.locator('[data-section="code"]').click()
  const panel = page.locator('[data-group="subagent-model-tiers"]')
  const light = panel.locator('[data-subagent-tier="explore-light"] select')
  const strong = panel.locator('[data-subagent-tier="explore-strong"] select')
  const save = panel.locator('[data-action="save-subagent-models-explore"]')
  await expect(light).toBeEnabled()
  await expect(light).toHaveValue(saved.light)
  await expect(light.locator("option:checked")).toBeDisabled()
  await expect(strong).toHaveValue(saved.strong)
  await expect(panel.locator('option[value$="/hidden"]')).toHaveCount(0)
  await expect(save).toBeDisabled()
  await light.selectOption("other/org/luna")
  await expect(save).toBeEnabled()
  await expect(panel.locator('[data-tier-role="explore"] .gui-v2-settings-row-hint')).toHaveCount(0)
})
