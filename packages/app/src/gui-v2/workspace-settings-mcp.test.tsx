import { afterEach, expect, test } from "bun:test"
import type { McpStatus, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { render } from "solid-js/web"
import type { McpConfigEntry } from "./workspace-settings-mcp"
import { parseMcpCommand, SettingsMcpGroup } from "./workspace-settings-mcp"
import type { SettingsMcpKey } from "./workspace-settings-mcp.strings"
import { settingsMcpT } from "./workspace-settings-mcp.strings"

// Focused headless tests for the MCP settings group: runtime state per directory,
// one in-flight operation per server, and config toggles kept separate from it.

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
})

async function waitFor(check: () => boolean) {
  const limit = Date.now() + 2000
  while (!check()) {
    if (Date.now() >= limit) throw Error("Expected UI state did not arrive")
    await Bun.sleep(5)
  }
}

type McpCall = { method: "status" | "connect" | "disconnect"; params?: { name?: string; directory?: string } }

function fakeClient(input: {
  status: () => Record<string, McpStatus>
  connect?: (params: { name: string; directory?: string }) => Promise<unknown>
  disconnect?: (params: { name: string; directory?: string }) => Promise<unknown>
}) {
  const calls: McpCall[] = []
  const client = {
    mcp: {
      status: async (params?: { directory?: string }) => {
        calls.push({ method: "status", params })
        return { data: input.status() }
      },
      connect: async (params: { name: string; directory?: string }) => {
        calls.push({ method: "connect", params })
        return input.connect ? input.connect(params) : { data: true }
      },
      disconnect: async (params: { name: string; directory?: string }) => {
        calls.push({ method: "disconnect", params })
        return input.disconnect ? input.disconnect(params) : { data: true }
      },
    },
  } as unknown as OpencodeClient
  return { client, calls }
}

function statusReads(calls: McpCall[]) {
  return calls.filter((call) => call.method === "status").length
}

function mount(props: {
  client: OpencodeClient
  directory?: string
  entries?: Array<[string, McpConfigEntry]>
  busy?: boolean
  onToggleConfig?: (name: string, enabled: boolean) => void
  onConfigChanged?: () => void
}) {
  cleanups.push(
    render(
      () => (
        <SettingsMcpGroup
          client={props.client}
          directory={props.directory}
          entries={props.entries ?? []}
          busy={props.busy}
          onToggleConfig={props.onToggleConfig ?? (() => {})}
          onConfigChanged={props.onConfigChanged}
        />
      ),
      document.body,
    ),
  )
}

function row(name: string) {
  return document.querySelector(`[data-mcp="${name}"]`)
}

test("all seven runtime statuses render their own label", async () => {
  const statuses: Record<string, McpStatus> = {
    connected: { status: "connected" },
    disabled: { status: "disabled" },
    connecting: { status: "connecting" },
    deferred: { status: "deferred" },
    failed: { status: "failed", error: "handshake refused" },
    needs_auth: { status: "needs_auth" },
    needs_client_registration: { status: "needs_client_registration", error: "register this client" },
  }
  const fake = fakeClient({ status: () => statuses })
  mount({ client: fake.client })

  await waitFor(() => document.querySelectorAll("[data-mcp]").length === 7)
  const expected: Array<[string, SettingsMcpKey]> = [
    ["connected", "status.connected"],
    ["disabled", "status.disabled"],
    ["connecting", "status.connecting"],
    ["deferred", "status.deferred"],
    ["failed", "status.failed"],
    ["needs_auth", "status.needs_auth"],
    ["needs_client_registration", "status.needs_client_registration"],
  ]
  for (const [name, key] of expected) {
    expect(row(name)?.textContent).toContain(settingsMcpT(key))
  }
  expect(document.body.textContent).toContain("handshake refused")
  expect(document.body.textContent).toContain("register this client")
})

test("disconnecting a connected server calls disconnect and rereads the status", async () => {
  let current: Record<string, McpStatus> = { local: { status: "connected" } }
  const fake = fakeClient({
    status: () => current,
    disconnect: async () => {
      current = { local: { status: "disabled" } }
      return { data: true }
    },
  })
  mount({ client: fake.client })

  await waitFor(() => row("local")?.getAttribute("data-mcp-status") === "connected")
  const before = statusReads(fake.calls)
  document.querySelector<HTMLButtonElement>('[data-mcp="local"] [data-action="disconnect-mcp"]')!.click()

  await waitFor(() => row("local")?.getAttribute("data-mcp-status") === "disabled")
  expect(fake.calls.filter((call) => call.method === "disconnect")).toEqual([
    { method: "disconnect", params: { name: "local" } },
  ])
  expect(statusReads(fake.calls)).toBe(before + 1)
})

test("failed and disabled servers connect and reread the status", async () => {
  let current: Record<string, McpStatus> = {
    failed: { status: "failed", error: "offline" },
    disabled: { status: "disabled" },
  }
  const fake = fakeClient({
    status: () => current,
    connect: async (params) => {
      current = { ...current, [params.name]: { status: "connected" } }
      return { data: true }
    },
  })
  mount({ client: fake.client })

  await waitFor(() => row("failed")?.getAttribute("data-mcp-status") === "failed")
  const before = statusReads(fake.calls)
  document.querySelector<HTMLButtonElement>('[data-mcp="failed"] [data-action="connect-mcp"]')!.click()
  await waitFor(() => row("failed")?.getAttribute("data-mcp-status") === "connected")

  document.querySelector<HTMLButtonElement>('[data-mcp="disabled"] [data-action="connect-mcp"]')!.click()
  await waitFor(() => row("disabled")?.getAttribute("data-mcp-status") === "connected")

  expect(fake.calls.filter((call) => call.method === "connect").map((call) => call.params)).toEqual([
    { name: "failed" },
    { name: "disabled" },
  ])
  expect(statusReads(fake.calls)).toBe(before + 2)
})

test("a slow connection blocks duplicate requests only for that server", async () => {
  let release!: (result: unknown) => void
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const fake = fakeClient({
    status: () => ({ a: { status: "disabled" }, b: { status: "disabled" } }),
    connect: async ({ name }) => name === "a" ? gate : { data: true },
  })
  mount({ client: fake.client })

  await waitFor(() => document.querySelectorAll('[data-action="connect-mcp"]').length === 2)
  document.querySelector<HTMLButtonElement>('[data-mcp="a"] [data-action="connect-mcp"]')!.click()
  await waitFor(() => document.querySelectorAll('[data-action="connect-mcp"]:disabled').length === 1)
  document.querySelector<HTMLButtonElement>('[data-mcp="a"] [data-action="connect-mcp"]')!.click()
  document.querySelector<HTMLButtonElement>('[data-mcp="b"] [data-action="connect-mcp"]')!.click()
  await waitFor(() => statusReads(fake.calls) === 2)
  expect(fake.calls.filter((call) => call.method === "connect").map((call) => call.params?.name)).toEqual(["a", "b"])
  expect(document.querySelector('[data-mcp="a"] [data-action="connect-mcp"]:disabled')).not.toBeNull()

  release({ data: true })
  await waitFor(() => document.querySelectorAll('[data-action="connect-mcp"]:disabled').length === 0)
})

test("a thrown connect failure surfaces an alert and still rereads the status", async () => {
  const fake = fakeClient({
    status: () => ({ broken: { status: "failed", error: "still broken" } }),
    connect: async () => {
      throw Error("offline")
    },
  })
  mount({ client: fake.client })

  await waitFor(() => row("broken")?.getAttribute("data-mcp-status") === "failed")
  const before = statusReads(fake.calls)
  document.querySelector<HTMLButtonElement>('[data-mcp="broken"] [data-action="connect-mcp"]')!.click()

  await waitFor(() => !!document.querySelector('[data-slot="settings-mcp-error"]'))
  await waitFor(() => statusReads(fake.calls) === before + 1)
  expect(document.querySelector('[data-slot="settings-mcp-error"]')?.textContent).toBe(
    settingsMcpT("action.connectFailed", { name: "broken" }),
  )
  await waitFor(() => document.querySelectorAll('[data-action="connect-mcp"]:disabled').length === 0)
})

test("servers only present in the runtime status are listed without a config toggle", async () => {
  const fake = fakeClient({ status: () => ({ "runtime-only": { status: "connected" } }) })
  mount({
    client: fake.client,
    entries: [["configured", { type: "remote", url: "https://example.com" }]],
  })

  await waitFor(() => !!row("runtime-only"))
  expect(row("configured")).not.toBeNull()
  expect(row("runtime-only")?.getAttribute("data-mcp-status")).toBe("connected")
  expect(document.querySelector('[data-mcp="runtime-only"] [data-action="toggle-mcp"]')).toBeNull()
  expect(document.querySelector('[data-mcp="configured"] [data-action="toggle-mcp"]')).not.toBeNull()
})

test("the current directory scopes status reads and runtime operations", async () => {
  const fake = fakeClient({ status: () => ({ scoped: { status: "disabled" } }) })
  mount({ client: fake.client, directory: "C:\\repo" })

  await waitFor(() => !!row("scoped"))
  expect(fake.calls[0]).toEqual({ method: "status", params: { directory: "C:\\repo" } })
  document.querySelector<HTMLButtonElement>('[data-mcp="scoped"] [data-action="connect-mcp"]')!.click()
  await waitFor(() => fake.calls.some((call) => call.method === "connect"))
  expect(fake.calls.find((call) => call.method === "connect")?.params).toEqual({
    name: "scoped",
    directory: "C:\\repo",
  })
})

test("the config toggle stays separate from the runtime connection", async () => {
  const toggles: Array<[string, boolean]> = []
  const fake = fakeClient({ status: () => ({ saved: { status: "disabled" } }) })
  mount({
    client: fake.client,
    entries: [["saved", { type: "local", command: ["mcp"], enabled: false }]],
    onToggleConfig: (name, enabled) => toggles.push([name, enabled]),
  })

  await waitFor(() => !!document.querySelector('[data-mcp="saved"] [data-action="toggle-mcp"]'))
  document.querySelector<HTMLButtonElement>('[data-mcp="saved"] [data-action="toggle-mcp"]')!.click()
  expect(toggles).toEqual([["saved", true]])
  expect(fake.calls.some((call) => call.method === "connect" || call.method === "disconnect")).toBe(false)
})

// ---- 新增 / 删除 / 授权：走独立端点，写的是全局配置 ----

type ManageCall = { method: string; params: unknown }

function manageClient(input: {
  status: () => Record<string, McpStatus>
  add?: (params: unknown) => Promise<unknown>
  remove?: (params: unknown) => Promise<unknown>
  authenticate?: (params: unknown) => Promise<unknown>
  clearAuth?: (params: unknown) => Promise<unknown>
}) {
  const calls: ManageCall[] = []
  const client = {
    mcp: {
      status: async () => ({ data: input.status() }),
      connect: async () => ({ data: true }),
      disconnect: async () => ({ data: true }),
      add: async (params: unknown) => {
        calls.push({ method: "add", params })
        return input.add ? input.add(params) : { data: {} }
      },
      remove: async (params: unknown) => {
        calls.push({ method: "remove", params })
        return input.remove ? input.remove(params) : { data: true }
      },
      auth: {
        authenticate: async (params: unknown) => {
          calls.push({ method: "authenticate", params })
          return input.authenticate ? input.authenticate(params) : { data: { status: "connected" } }
        },
        remove: async (params: unknown) => {
          calls.push({ method: "clearAuth", params })
          return input.clearAuth ? input.clearAuth(params) : { data: { success: true } }
        },
      },
    },
  } as unknown as OpencodeClient
  return { client, calls }
}

function setInput(action: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(`[data-action="${action}"]`)!
  input.value = value
  input.dispatchEvent(new Event("input", { bubbles: true }))
}

function selectType(value: string) {
  const select = document.querySelector<HTMLSelectElement>('[data-action="mcp-type"]')!
  select.value = value
  select.dispatchEvent(new Event("change", { bubbles: true }))
}

test("adding a local server posts the parsed command and asks the parent to reread config", async () => {
  let refreshed = 0
  const fake = manageClient({ status: () => ({}) })
  mount({ client: fake.client, onConfigChanged: () => refreshed++ })

  document.querySelector<HTMLButtonElement>('[data-action="add-mcp"]')!.click()
  await waitFor(() => !!document.querySelector('[data-slot="mcp-form"]'))
  setInput("mcp-name", "files")
  setInput("mcp-command", 'npx -y @scope/server-filesystem "C:\\my repo"')
  document.querySelector<HTMLFormElement>('[data-slot="mcp-form"]')!.dispatchEvent(new Event("submit", { cancelable: true }))

  await waitFor(() => fake.calls.some((call) => call.method === "add"))
  expect(fake.calls.find((call) => call.method === "add")?.params).toEqual({
    name: "files",
    config: { type: "local", command: ["npx", "-y", "@scope/server-filesystem", "C:\\my repo"], enabled: true },
  })
  await waitFor(() => refreshed > 0)
  await waitFor(() => !document.querySelector('[data-slot="mcp-form"]'))
})

test("a remote server rejects a non-http url before calling add", async () => {
  const fake = manageClient({ status: () => ({}) })
  mount({ client: fake.client })

  document.querySelector<HTMLButtonElement>('[data-action="add-mcp"]')!.click()
  await waitFor(() => !!document.querySelector('[data-slot="mcp-form"]'))
  setInput("mcp-name", "remote")
  selectType("remote")
  setInput("mcp-url", "ftp://example.com")
  document.querySelector<HTMLFormElement>('[data-slot="mcp-form"]')!.dispatchEvent(new Event("submit", { cancelable: true }))

  await waitFor(() => !!document.querySelector('[data-slot="mcp-form-error"]'))
  expect(document.querySelector('[data-slot="mcp-form-error"]')?.textContent).toBe(settingsMcpT("form.urlInvalid"))
  expect(fake.calls.some((call) => call.method === "add")).toBe(false)
})

test("a duplicate name is refused without calling add", async () => {
  const fake = manageClient({ status: () => ({ taken: { status: "disabled" } }) })
  mount({ client: fake.client })

  await waitFor(() => !!row("taken"))
  document.querySelector<HTMLButtonElement>('[data-action="add-mcp"]')!.click()
  await waitFor(() => !!document.querySelector('[data-slot="mcp-form"]'))
  setInput("mcp-name", "taken")
  setInput("mcp-command", "mcp")
  document.querySelector<HTMLFormElement>('[data-slot="mcp-form"]')!.dispatchEvent(new Event("submit", { cancelable: true }))

  await waitFor(() => !!document.querySelector('[data-slot="mcp-form-error"]'))
  expect(document.querySelector('[data-slot="mcp-form-error"]')?.textContent).toBe(settingsMcpT("form.nameTaken"))
  expect(fake.calls.some((call) => call.method === "add")).toBe(false)
})

test("deleting a server needs a second click and then calls remove", async () => {
  let refreshed = 0
  const fake = manageClient({ status: () => ({ gone: { status: "connected" } }) })
  mount({ client: fake.client, directory: "C:\\repo", onConfigChanged: () => refreshed++ })

  await waitFor(() => !!row("gone"))
  document.querySelector<HTMLButtonElement>('[data-mcp="gone"] [data-action="remove-mcp"]')!.click()
  expect(fake.calls.some((call) => call.method === "remove")).toBe(false)

  document.querySelector<HTMLButtonElement>('[data-mcp="gone"] [data-action="confirm-remove-mcp"]')!.click()
  await waitFor(() => fake.calls.some((call) => call.method === "remove"))
  expect(fake.calls.find((call) => call.method === "remove")?.params).toEqual({ name: "gone", directory: "C:\\repo" })
  await waitFor(() => refreshed > 0)
})

test("needs_auth offers authorize and a remote server can clear its authorization", async () => {
  const fake = manageClient({ status: () => ({ locked: { status: "needs_auth" } }) })
  mount({ client: fake.client, entries: [["locked", { type: "remote", url: "https://example.com/mcp" }]] })

  await waitFor(() => !!document.querySelector('[data-mcp="locked"] [data-action="authenticate-mcp"]'))
  document.querySelector<HTMLButtonElement>('[data-mcp="locked"] [data-action="authenticate-mcp"]')!.click()
  await waitFor(() => fake.calls.some((call) => call.method === "authenticate"))
  expect(fake.calls.find((call) => call.method === "authenticate")?.params).toEqual({ name: "locked" })

  // 授权还在收尾时按钮是禁用的；等它结束再走清除授权的二次确认。
  await waitFor(() => document.querySelectorAll('[data-action="clear-mcp-auth"]:disabled').length === 0)
  document.querySelector<HTMLButtonElement>('[data-mcp="locked"] [data-action="clear-mcp-auth"]')!.click()
  expect(fake.calls.some((call) => call.method === "clearAuth")).toBe(false)
  document.querySelector<HTMLButtonElement>('[data-mcp="locked"] [data-action="confirm-clear-mcp-auth"]')!.click()
  await waitFor(() => fake.calls.some((call) => call.method === "clearAuth"))
})

test("quoted arguments stay one token and empty quotes are dropped", () => {
  expect(parseMcpCommand('npx -y "my server" \'a b\' ""')).toEqual(["npx", "-y", "my server", "a b"])
  expect(parseMcpCommand("   ")).toEqual([])
})

test("same-name external plugins expose their resolved version, location and state only", async () => {
  const { client } = fakeClient({ status: () => ({}) })
  const queries: string[] = []
  Object.assign(client, { config: { plugins: async ({ directory }: { directory: string }) => {
    queries.push(directory)
    return { data: [
      { name: "demo", version: "1.2", source: "/project/settings", target: "/demo.js", scope: "local", status: "active", loadMs: 3, options: "PRIVATE" },
      { name: "demo", version: "1.0", source: "/other", scope: "global", status: "failed", loadMs: 9 },
    ] }
  } } })
  mount({ client, directory: "/project" })
  await waitFor(() => document.querySelectorAll('[data-plugin="demo"]').length === 2)
  const text = document.querySelector('[data-group="plugins"]')!.textContent!
  for (const label of ["/project/settings", "/demo.js", "1.2", "1.0", "9 ms"]) expect(text).toContain(label)
  expect(text).not.toContain("PRIVATE")
  expect(queries).toEqual(["/project"])
})
