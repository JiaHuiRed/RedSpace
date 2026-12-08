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
