// 设置的工程页：agents、permissions、MCP 都从 /global/config 读写。
import { expect, test } from "@playwright/test"
import type { Model } from "@redcode-ai/sdk/v2/client"
import { json, mockRedCodeServer } from "../utils/mock-server"
import { captureVisual } from "../utils/capture-visual"
import { fixture, pageMessages } from "./session-timeline.fixture"

test.use({ trace: "off" })

const PORT = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"

type Call = { method: string; path: string; body?: unknown }

test("service diagnostics keep formatter details available when language status fails", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "en" })))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route("**/global/health*", (route) => json(route, { healthy: true, version: "1.2.3" }))
  await page.route("**/lsp?*", (route) => json(route, { error: "unavailable" }, 503))
  await page.route("**/formatter?*", (route) => json(route, [{ name: "prettier", enabled: true, extensions: [".ts", ".tsx"] }]))
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  await page.locator('[data-action="open-settings"]').click()
  await page.locator('.gui-v2-settings [data-section="service"]').click()
  const pane = page.locator('[data-slot="settings-service"]')
  await expect(pane.locator('[data-service="version"]')).toContainText("1.2.3")
  await expect(pane.locator('[data-kind="lsp"]')).toHaveAttribute("data-state", "failed")
  const formatters = pane.locator('[data-kind="formatter"]')
  await expect(formatters.locator("summary .gui-v2-settings-row-value")).toHaveText("1 item")
  await formatters.locator("summary").click()
  await expect(formatters.locator("li")).toContainText("prettier")
  await formatters.locator("li").scrollIntoViewIfNeeded()
  await expect(formatters.locator("li")).toBeInViewport()
  await captureVisual(page, info, "service.png")
})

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

  // Open settings before the catalog has resolved the routed project.
  const catalog = Promise.withResolvers<void>()
  await page.route(
    (url) => url.port === PORT && url.pathname === "/project",
    async (route) => {
      await catalog.promise
      await route.fallback()
    },
  )
  try {
    await page.goto(`/v2.html#code/${fixture.project.id}`)
    await page.locator('[data-action="open-settings"]').click()
    await page.locator('[data-section="code"]').click()
    expect(reads).toEqual([])
  } finally {
    catalog.resolve()
  }
  const row = page.locator('[data-slot="settings-code"] [data-mcp="ctx-local"]')
  await expect(row).toHaveAttribute("data-mcp-status", "failed")
  await expect(row).toContainText("spawn EADDRINUSE")

  await row.locator('[data-action="connect-mcp"]').click()
  await expect(row).toHaveAttribute("data-mcp-status", "connected")
  await row.locator('[data-action="disconnect-mcp"]').click()
  await expect(row).toHaveAttribute("data-mcp-status", "disabled")

  // 状态读取和两次操作都带着外壳当前的目录，不落到服务端默认实例。
  expect(reads.length).toBeGreaterThanOrEqual(3)
  expect(reads).toEqual(reads.map(() => fixture.directory))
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
  const name = form.locator("input[aria-label]").first()
  await name.fill("two words")
  await expect(form.locator('[data-slot="command-error"]')).toBeVisible()
  await expect(section.locator('[data-action="command-save"]')).toBeDisabled()
  await name.fill("init")
  await expect(form.locator('[data-slot="command-error"]')).toBeVisible()
  await name.fill("ship")
  await form.locator("textarea").fill("Ship $ARGUMENTS\nCheck results")
  await section.locator('[data-action="command-save"]').click()
  await expect.poll(() => calls.length).toBe(2)
  const saved = (calls[1]!.body as { command: Record<string, { template: string }> }).command
  expect(saved.ship!.template).toBe("Ship $ARGUMENTS\nCheck results")
  await section.locator('[data-action="command-edit"]').click()
  await expect(name).toBeDisabled()
  await form.locator("textarea").fill("Deploy $ARGUMENTS")
  await form.locator('input[aria-label]').last().fill("docs")
  await expect(form.locator("pre")).toHaveText("Deploy docs")
  await section.locator('[data-action="command-save"]').click()
  await expect(section).toContainText("Deploy $ARGUMENTS")
  await section.locator('[data-action="command-copy"]').click()
  await expect(name).toHaveValue("ship-copy")
  await expect(form.locator("textarea")).toHaveValue("Deploy $ARGUMENTS")
  await name.fill("ship")
  await expect(section.locator('[data-action="command-save"]')).toBeDisabled()
  await section.locator('[data-action="command-cancel"]').click()
  await section.locator('[data-action="command-remove"]').click()
  await expect(section).not.toContainText("/ship")
  await section.locator('[data-action="command-undo"]').click()
  await expect(section).toContainText("/ship")
  expect(calls).toHaveLength(5)
})

test("shortcut remapping preserves the draft, rejects conflicts, and survives reload", async ({ page }, info) => {
  const zh = info.project.use.locale?.startsWith("zh")
  await page.addInitScript(() => {
    if (localStorage.getItem("settings.v3")) return
    localStorage.setItem("settings.v3", JSON.stringify({ keybinds: { "terminal.toggle": "alt+8" } }))
  })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  const editor = page.locator('main textarea[data-slot="draft"]')
  const dialog = page.getByRole("dialog", { name: zh ? "设置" : "Settings" })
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
  await expect(dialog.locator('[data-slot="shortcut-error"]')).toContainText(zh ? "切换工程终端" : "Toggle terminal")
  await expect(row.locator('[data-slot="shortcut-error"]')).toBeInViewport({ ratio: 1 })
  await edit.press("ControlOrMeta+c")
  await expect(dialog.locator('[data-slot="shortcut-error"]')).toContainText(zh ? "保留键" : "reserved")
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
  await expect(edit).toContainText(zh ? "未绑定" : "Unassigned")

  const reset = row.locator('[data-action="shortcut-reset"]')
  await reset.click()
  await expect(edit).toBeFocused()
  await expect(reset).toBeDisabled()
  await page.keyboard.press("Escape")
  await page.keyboard.press("ControlOrMeta+k")
  await expect(search).toBeFocused()
})

test("agent descriptions stay inside their own rows at large text sizes and narrow widths", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route((url) => url.port === PORT && url.pathname === "/agent", (route) => json(route, [
    { name: "execute", mode: "subagent", description: "实现与修复子代理。".repeat(10) },
    { name: "explore", mode: "subagent", description: "Read-only investigator for FIND, DESIGN, and REVIEW. ".repeat(6) },
    { name: "plan", mode: "primary", description: "Plan mode. Disallows all edit tools." },
    ...Array.from({ length: 6 }, (_, i) => ({ name: `agent-${i}`, mode: "subagent" })),
  ]))
  await page.goto(`/v2.html#code/${fixture.project.id}`)
  await page.locator('[data-action="open-settings"]').click()
  await page.locator('[data-section="code"]').click()
  const group = page.locator('[data-group="agents"] .gui-v2-settings-rows')
  await expect(group.locator("[data-agent]")).toHaveCount(9)
  await group.evaluate((el) => el.style.setProperty("--gui-v2-font-scale", "1.5"))
  for (const width of [1280, 600, 390]) {
    await page.setViewportSize({ width, height: 800 })
    expect(await group.evaluate((el) => [...el.children].every((row) => {
      const rect = row.getBoundingClientRect()
      const copy = row.querySelector(".gui-v2-settings-row-copy")!.getBoundingClientRect()
      return copy.top >= rect.top && copy.bottom <= rect.bottom && row.scrollWidth <= row.clientWidth + 1
    }))).toBe(true)
  }
})

test("subagent menus stay next to their own button when settings scroll or resize", async ({ page }, info) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route((url) => url.port === PORT && url.pathname === "/agent", (route) =>
    json(route, Array.from({ length: 12 }, (_, i) => ({ name: `agent-${i}`, mode: "subagent" }))),
  )
  await page.goto(`/v2.html#code/${fixture.project.id}`)
  // 模拟支持 anchor() 语法但未解析出调用按钮的浏览器。
  await page.addStyleTag({ content: ".tier-popover { position-anchor: --missing }" })
  await page.locator('[data-action="open-settings"]').click()
  await page.locator('[data-section="code"]').click()
  const menu = page.locator(".tier-popover:popover-open")
  const search = menu.getByRole("searchbox")
  const content = page.locator(".gui-v2-settings-content")
  // The async agent list above the tiers shifts the buttons when it fills in.
  await expect(content.locator('[data-group="agents"] [data-agent]')).toHaveCount(12)
  for (const tier of ["explore-light", "execute-strong"]) {
    await page.setViewportSize({ width: 1600, height: 960 })
    const button = page.locator(`[data-subagent-tier="${tier}"]`)
    await button.evaluate((el) => el.scrollIntoView({ block: "center" }))
    await button.click()
    await expect(search).toBeFocused()
    const anchored = async () => {
      const anchor = (await button.boundingBox())!
      const box = (await menu.boundingBox())!
      const gap = Math.max(box.y - anchor.y - anchor.height, anchor.y - box.y - box.height)
      return Math.abs(box.x - anchor.x) < 2 && gap >= 6 && gap <= 10
    }
    await expect.poll(anchored).toBe(true)
    await content.evaluate((el) => el.scrollBy(0, -48))
    await expect.poll(anchored).toBe(true)
    await page.setViewportSize({ width: 1280, height: 720 })
    await expect(button).toBeInViewport({ ratio: 1 })
    await expect.poll(anchored).toBe(true)
    await expect(menu).toBeInViewport({ ratio: 1 })
    await captureVisual(page, info, `tier-${tier}.png`)
    await search.fill("opus")
    await expect.poll(anchored).toBe(true)
    expect((await menu.boundingBox())!.y).toBeLessThan((await button.boundingBox())!.y)
    await search.press("Escape")
    await expect(search).toHaveValue("")
    await page.keyboard.press("Escape")
    await expect(button).toBeFocused()
  }
  await page.locator('[data-subagent-tier="execute-strong"]').click()
  await expect(menu).toBeVisible()
  await content.evaluate((el) => el.scrollTo(0, 0))
  await expect(menu).toHaveCount(0)
})

test("subagent tiers share the composer picker, save effort per model and reset", async ({ page }, info) => {
  const provider = structuredClone(fixture.provider)
  const first = provider.all[0]!
  const original = first.models["claude-opus-4-6"]
  const models: Record<string, typeof original & Pick<Model, "variants">> = first.models
  models.luna = { ...original, id: "luna", name: "Luna", variants: {} }
  models.terra = { ...original, id: "terra", name: "Terra", variants: { low: {}, high: {} } }
  for (const key of ["small", "medium", "large"]) models[key] = { ...original, id: key, name: key }
  const id = first.id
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
  const light = panel.locator('[data-subagent-tier="execute-light"]')
  const strong = panel.locator('[data-subagent-tier="execute-strong"]')
  const picker = panel.locator('[data-component="model-effort-picker"]')
  const save = panel.locator('[data-action="save-subagent-models-execute"]')
  const hint = panel.locator('[data-tier-role="execute"] .gui-v2-settings-row-hint')
  const zh = info.project.use.locale?.startsWith("zh")
  await expect(panel.locator(".tier-choice > span")).toHaveText(
    zh ? ["轻量", "更强", "常规", "攻坚"] : ["Light", "Strong", "Standard", "Complex"],
  )
  await expect(save).toBeDisabled()
  await light.click()
  await picker.locator('[data-model-id="luna"]').click()
  await expect(picker).toHaveCount(0)
  await expect(save).toBeDisabled()
  await strong.click()
  await picker.locator('[data-model-id="luna"]').click()
  await expect(save).toBeDisabled()
  await expect(hint).toBeVisible()
  await strong.click()
  const search = picker.getByRole("searchbox")
  await expect(search).toBeFocused()
  await search.fill("terRA")
  await expect(picker.locator("[data-model-id]")).toHaveCount(1)
  await search.press("Enter")
  await picker.locator('[data-slot="effort-slider-v2-thumb"]').press("End")
  await expect(strong).toContainText("high")
  await page.keyboard.press("Escape")
  await expect(picker).toHaveCount(0)
  await expect(strong).toBeFocused()
  await expect(hint).toContainText(/provider|供应商/)
  expect(calls).toHaveLength(0)
  await save.click()
  await expect(save).toBeDisabled()
  await expect(light).toContainText("Luna")
  await expect(strong).toContainText("high")
  expect(calls[0]).toEqual({ subagent_models: { execute: { light: `${id}/luna`, strong: `${id}/terra`, strong_variant: "high" } } })
  await page.setViewportSize({ width: 390, height: 680 })
  await panel.evaluate((el) => el.style.setProperty("--gui-v2-font-scale", "1.5"))
  await strong.click()
  await expect(picker.locator(".e-value")).toHaveText("high")
  await expect(panel.locator(".tier-popover:popover-open")).toBeInViewport({ ratio: 1 })
  await picker.locator('[data-action="reset-effort"]').click()
  await page.keyboard.press("Escape")
  await save.click()
  await expect(save).toBeDisabled()
  expect(calls[1]).toEqual({ subagent_models: { execute: { light: `${id}/luna`, strong: `${id}/terra`, strong_variant: "default" } } })
  await panel.locator('[data-action="reset-subagent-models-execute"]').click()
  await expect(light).not.toContainText("Luna")
  await expect(strong).not.toContainText("Terra")
  expect(calls[2]).toEqual({ subagent_models: { execute: "inherit" } })
  await expect(hint).toHaveCount(0)
})

test("tier settings use connected visible models and retain unavailable saved IDs", async ({ page }) => {
  const provider = structuredClone(fixture.provider)
  const current = provider.all[0]!
  const model = current.models["claude-opus-4-6"]!
  const saved = { light: "offline/light", strong: `${current.id}/claude-opus-4-6` }
  const other = { ...current, id: "other", name: "Other", models: { "org/luna": { ...model, id: "org/luna", name: "Luna", variants: {} } } }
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
  const light = panel.locator('[data-subagent-tier="explore-light"]')
  const strong = panel.locator('[data-subagent-tier="explore-strong"]')
  const picker = panel.locator('[data-component="model-effort-picker"]')
  const save = panel.locator('[data-action="save-subagent-models-explore"]')
  await expect(light).toBeEnabled()
  await expect(light).toContainText(saved.light)
  await expect(strong).toContainText(model.name)
  await expect(save).toBeDisabled()
  await light.click()
  await expect(picker.locator('[data-model-id="hidden"]')).toHaveCount(0)
  await picker.getByRole("searchbox").fill("other org/luna")
  await expect(picker.locator("[data-model-id]")).toHaveCount(1)
  await page.keyboard.press("Escape")
  await picker.locator(".mep-provider-row").click()
  await expect(picker.locator('[data-action="manage-models"], [data-action="connect-provider"]')).toHaveCount(0)
  await picker.locator('.mep-fly-row[data-provider-id="other"]').click()
  await expect(light).toContainText(saved.light)
  await picker.locator('[data-model-id="org/luna"]').click()
  await expect(light).toContainText("Luna")
  await expect(save).toBeEnabled()
  await expect(panel.locator('[data-tier-role="explore"] .gui-v2-settings-row-hint')).toHaveCount(0)
})

test("tool concurrency uses the shared slider, saves only on request and can restore runtime defaults", async ({
  page,
}, info) => {
  const calls: unknown[] = []
  let config = { experimental: { repeated_tool_failure_limit: 5, parallel_tool_limit: "auto" as number | string } }
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(
    (url) => url.port === PORT && url.pathname === "/global/config",
    async (route) => {
      if (route.request().method() === "GET") return json(route, config)
      const body = route.request().postDataJSON()
      calls.push(body)
      config = { experimental: { ...config.experimental, ...body.experimental } }
      return json(route, config)
    },
  )
  await page.goto(`/v2.html#code/${fixture.project.id}`)
  await page.locator('[data-action="open-settings"]').click()
  await page.locator('[data-section="code"]').click()
  const group = page.locator('[data-group="parallel-tools"]')
  const value = group.locator("output")
  const slider = group.locator('[data-slot="effort-slider-v2-thumb"]')
  const save = group.locator('[data-action="save-tool-limit"]')
  await expect(group.locator("select")).toHaveCount(0)
  await expect(value).toHaveAttribute("data-value", "auto")
  await expect(slider).toBeVisible()
  await expect(group.locator("[inert]")).toHaveCount(0)
  await expect(save).toBeDisabled()
  await slider.press("ArrowRight")
  await expect(value).toHaveAttribute("data-value", "1")
  for (let i = 0; i < 3; i++) await slider.press("ArrowRight")
  await expect(value).toHaveAttribute("data-value", "4")
  const track = group.locator('[data-slot="effort-slider-v2"]')
  expect((await track.boundingBox())!.width).toBeGreaterThanOrEqual(160)
  const actions = group.locator(".gui-v2-tool-limit-actions button")
  expect((await actions.first().boundingBox())!.y).toBeCloseTo((await actions.last().boundingBox())!.y, 0)
  expect(calls).toHaveLength(0)
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL) await group.screenshot({ path: info.outputPath("parallel.png") })
  await save.click()
  await expect.poll(() => calls).toEqual([{ experimental: { parallel_tool_limit: 4 } }])
  await expect(save).toBeDisabled()
  await expect(group.locator("[inert]")).toHaveCount(0)
  await expect(value).toHaveAttribute("data-value", "4")
  await page.setViewportSize({ width: 480, height: 780 })
  await page.emulateMedia({ colorScheme: "light" })
  await slider.press("End")
  await expect(value).toHaveAttribute("data-value", "10")
  await expect.poll(() => group.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL) await group.screenshot({ path: info.outputPath("parallel-narrow.png") })
  await group.locator('[data-action="reset-tool-limit"]').click()
  await expect(value).toHaveAttribute("data-value", "auto")
  expect(calls).toHaveLength(1)
  await save.click()
  await expect.poll(() => calls[1]).toEqual({ experimental: { parallel_tool_limit: "auto" } })
  await expect(save).toBeDisabled()
})
