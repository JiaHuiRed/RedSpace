import { afterEach, expect, test } from "bun:test"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { render } from "solid-js/web"
import { LanguageProvider } from "@/context/language"
import { PlatformProvider } from "@/context/platform"
import { SettingsCode } from "./workspace-settings-code"
import { workspaceSettingsPlatform } from "./workspace-settings-platform"

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
  localStorage.clear()
})

async function waitFor(check: () => boolean) {
  const limit = Date.now() + 2000
  while (!check()) {
    if (Date.now() >= limit) throw Error("Expected UI state did not arrive")
    await Bun.sleep(5)
  }
}

function mount(client: OpencodeClient) {
  cleanups.push(
    render(
      () => (
        <PlatformProvider value={workspaceSettingsPlatform()}>
          <LanguageProvider>
            <SettingsCode client={client} />
          </LanguageProvider>
        </PlatformProvider>
      ),
      document.body,
    ),
  )
}

function select(permission: string) {
  return document.querySelector<HTMLSelectElement>(`[data-permission="${permission}"] select`)!
}

test("choosing inherit deletes the override instead of writing a value", async () => {
  const removed: string[] = []
  const updates: unknown[] = []
  const client = {
    global: {
      config: {
        get: async () => ({ data: { permission: { edit: "deny", bash: "ask" } } }),
        update: async (input: unknown) => {
          updates.push(input)
          return { data: {} }
        },
        permissionRemove: async (input: { key: string }) => {
          removed.push(input.key)
          return { data: true }
        },
      },
    },
    app: { agents: async () => ({ data: [] }) },
    mcp: { status: async () => ({ data: {} }) },
  } as unknown as OpencodeClient

  mount(client)
  await waitFor(() => select("edit")?.value === "deny")
  expect(select("edit").value).toBe("deny")

  select("edit").value = "inherit"
  select("edit").dispatchEvent(new Event("change", { bubbles: true }))
  await waitFor(() => removed.length === 1)
  expect(removed).toEqual(["edit"])
  expect(updates.length).toBe(0)
})

test("a missing key falls back to the star rule", async () => {
  const client = {
    global: {
      config: {
        get: async () => ({ data: { permission: { "*": "ask" } } }),
        update: async () => ({ data: {} }),
        permissionRemove: async () => ({ data: true }),
      },
    },
    app: { agents: async () => ({ data: [] }) },
    mcp: { status: async () => ({ data: {} }) },
  } as unknown as OpencodeClient

  mount(client)
  await waitFor(() => select("bash")?.value === "ask")
  expect(select("bash").value).toBe("ask")
})

// ---- Shell 与只读清单 ----

function fullClient(input: {
  config?: Record<string, unknown>
  updates?: unknown[]
  shells?: Array<{ path: string; name: string; acceptable: boolean }>
  skills?: Array<{ name: string; description?: string; location: string; content: string }>
  commands?: Array<{ name: string; template: string; hints: string[] }>
  tools?: string[]
  instructions?: unknown
}) {
  return {
    client: {
      config: { providers: async () => ({ data: { providers: [] } }) },
      global: {
        config: {
          get: async () => ({ data: input.config ?? {} }),
          update: async (payload: unknown) => {
            input.updates?.push(payload)
            return { data: {} }
          },
          permissionRemove: async () => ({ data: true }),
        },
      },
      app: {
        agents: async () => ({ data: [] }),
        skills: async () => ({ data: input.skills ?? [] }),
        instructions: async () => ({ data: input.instructions }),
      },
      command: { list: async () => ({ data: input.commands ?? [] }) },
      tool: { ids: async () => ({ data: input.tools ?? [] }) },
      pty: { shells: async () => ({ data: input.shells ?? [] }) },
      mcp: { status: async () => ({ data: {} }) },
    } as unknown as OpencodeClient,
  }
}

test("a failed global config disables writes without hiding the inventory", async () => {
  const { client } = fullClient({ tools: ["bash"] })
  client.global.config.get = async () => { throw new Error("offline") }
  mount(client)
  await waitFor(() => !!document.querySelector('[data-kind="tools"][data-state="ready"]'))
  expect(select("edit").disabled).toBe(true)
  expect(document.querySelector<HTMLSelectElement>('[data-shell="default"] select')!.disabled).toBe(true)
})

test("an empty catalog preserves saved tiers and allows reverting to inheritance", async () => {
  const updates: unknown[] = []
  const execute = { light: "offline/light", strong: "offline/strong" }
  const { client } = fullClient({ config: { subagent_models: { execute } }, updates })
  mount(client)
  const panel = document.querySelector('[data-group="subagent-model-tiers"]')!
  const light = panel.querySelector<HTMLButtonElement>('button[data-subagent-tier="execute-light"]')!
  await waitFor(() => !!panel.querySelector('[role="status"]') && !!light.textContent?.includes(execute.light))
  expect(light.disabled).toBe(true)
  expect(light.textContent).toContain(execute.light)
  expect(panel.querySelector<HTMLButtonElement>('[data-action="save-subagent-models-execute"]')!.disabled).toBe(true)
  panel.querySelector<HTMLButtonElement>('[data-action="reset-subagent-models-execute"]')!.click()
  await waitFor(() => updates.length === 1)
  expect(updates[0]).toEqual({ config: { subagent_models: { execute: "inherit" } } })
})

test("choosing a shell writes only the shell key and keeps unusable shells out", async () => {
  const updates: unknown[] = []
  const { client } = fullClient({
    config: { shell: "" },
    updates,
    shells: [
      { path: "C://Program Files//Git//bin//bash.exe", name: "Git Bash", acceptable: true },
      { path: "C://broken.exe", name: "Broken", acceptable: false },
    ],
  })
  mount(client)

  await waitFor(() => document.querySelectorAll('[data-shell="default"] option').length === 2)
  const options = [...document.querySelectorAll<HTMLOptionElement>('[data-shell="default"] option')].map((o) => o.value)
  expect(options).toEqual(["", "C://Program Files//Git//bin//bash.exe"])

  const select = document.querySelector<HTMLSelectElement>('[data-shell="default"] select')!
  select.value = "C://Program Files//Git//bin//bash.exe"
  select.dispatchEvent(new Event("change", { bubbles: true }))
  await waitFor(() => updates.length === 1)
  expect(updates[0]).toEqual({ config: { shell: "C://Program Files//Git//bin//bash.exe" } })
})

test("the capability inventory shows counts and stays collapsed", async () => {
  const { client } = fullClient({
    skills: [{ name: "review", description: "Review code", location: "/x", content: "" }],
    commands: [{ name: "commit", template: "", hints: [] }],
    tools: ["bash", "read"],
    instructions: {
      sources: [{ path: "AGENTS.md", kind: "agents", bytes: 2048, status: "injected" }],
      totalBytes: 2048,
      budget: { maxSourceBytes: 1024, maxTotalBytes: 4096 },
    },
  })
  mount(client)

  await waitFor(() => document.querySelectorAll('[data-slot="inventory"][data-state="ready"]').length === 4)
  const summary = (kind: string) =>
    document.querySelector(`[data-slot="inventory"][data-kind="${kind}"] > summary`)?.textContent ?? ""
  expect(summary("skills")).toContain("1")
  expect(summary("commands")).toContain("1")
  expect(summary("tools")).toContain("2")
  expect(summary("instructions")).toContain("1")
  for (const kind of ["skills", "commands", "tools", "instructions"]) {
    expect(document.querySelector(`[data-slot="inventory"][data-kind="${kind}"]`)?.hasAttribute("open")).toBe(false)
  }
})

test("a server without the inventory endpoints still renders the page", async () => {
  const client = {
    global: {
      config: {
        get: async () => ({ data: { permission: { edit: "allow" } } }),
        update: async () => ({ data: {} }),
        permissionRemove: async () => ({ data: true }),
      },
    },
    app: { agents: async () => ({ data: [] }) },
    mcp: { status: async () => ({ data: {} }) },
  } as unknown as OpencodeClient

  mount(client)
  await waitFor(() => select("edit")?.value === "allow")
  const failed = [...document.querySelectorAll('[data-slot="inventory"][data-state="failed"]')]
  expect(failed.length).toBe(4)
  expect(document.querySelector('[data-shell="default"] select')?.hasAttribute("disabled")).toBe(true)
})
