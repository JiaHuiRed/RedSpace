import { afterEach, expect, jest, test } from "bun:test"
import { render } from "solid-js/web"
import type { ServerConnection } from "@/context/server"
import { connectionKey, type ServerConnectionEntry } from "./server-connections"
import { SettingsServers, type SettingsServersProps } from "./workspace-settings-servers"
import { settingsServersT } from "./workspace-settings-servers.strings"

// 无窗口、无服务端的定向测试：列表状态、切换、表单健康闸门和轮询生命周期。
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
  jest.useRealTimers()
})

async function flush() {
  for (let index = 0; index < 10; index++) await Promise.resolve()
}

async function waitFor(check: () => boolean) {
  const limit = Date.now() + 2000
  while (!check()) {
    if (Date.now() >= limit) throw Error("Expected UI state did not arrive")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function connection(
  url: string,
  extra: { displayName?: string; default?: boolean; http?: Partial<ServerConnection.HttpBase> } = {},
): ServerConnectionEntry {
  const entry: ServerConnectionEntry = { type: "http", http: { url, ...extra.http } }
  if (extra.displayName) entry.displayName = extra.displayName
  if (extra.default !== undefined) entry.default = extra.default
  return entry
}

function mount(props: SettingsServersProps) {
  cleanups.push(render(() => <SettingsServers {...props} />, document.body))
}

function row(key: string) {
  return document.querySelector<HTMLElement>(`[data-slot="server-row"][data-key="${key}"]`)
}

function submitForm() {
  document
    .querySelector<HTMLFormElement>('[data-slot="server-form"]')!
    .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
}

function typeInto(action: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(`[data-action="${action}"]`)!
  input.value = value
  input.dispatchEvent(new Event("input", { bubbles: true }))
}

test("the list shows name, address, current and default markers, and no plaintext password", async () => {
  const active = connection("https://b.example.test", {
    http: { url: "https://b.example.test", username: "kit", password: "top-secret" },
  })
  mount({
    connections: [connection("https://a.example.test", { default: true }), active],
    activeKey: "https://b.example.test",
    onChange: async () => {},
    onActivate: async () => {},
    checkHealth: async () => true,
  })
  await flush()

  expect(document.querySelectorAll('[data-slot="server-row"]')).toHaveLength(2)
  expect(row("https://a.example.test")?.getAttribute("data-current")).toBe("false")
  expect(row("https://b.example.test")?.getAttribute("data-current")).toBe("true")
  expect(row("https://b.example.test")?.querySelector('[data-slot="server-current-badge"]')?.textContent).toBe(
    settingsServersT("badge.current"),
  )
  expect(row("https://a.example.test")?.querySelector('[data-slot="server-default-badge"]')?.textContent).toBe(
    settingsServersT("badge.default"),
  )
  expect(row("https://a.example.test")?.textContent).toContain("a.example.test")
  expect(row("https://a.example.test")?.textContent).toContain("https://a.example.test")
  expect(document.body.textContent).not.toContain("top-secret")

  const currentSwitch = row("https://b.example.test")!.querySelector<HTMLButtonElement>(
    '[data-action="activate-server"]',
  )!
  expect(currentSwitch.disabled).toBe(true)
})

test("switching calls onActivate once with the selected connection", async () => {
  const target = connection("https://b.example.test")
  const activated: ServerConnectionEntry[] = []
  mount({
    connections: [connection("https://a.example.test"), target],
    activeKey: "https://a.example.test",
    onChange: async () => {},
    onActivate: async (conn) => {
      activated.push(conn)
    },
    checkHealth: async () => true,
  })
  await flush()

  row("https://b.example.test")!.querySelector<HTMLButtonElement>('[data-action="activate-server"]')!.click()
  await flush()
  expect(activated).toEqual([target])
})

test("a failed health check keeps the add form open and never calls onChange", async () => {
  const changes: ServerConnectionEntry[][] = []
  mount({
    connections: [],
    activeKey: "",
    onChange: async (next) => { changes.push(next) },
    onActivate: async () => {},
    checkHealth: async () => false,
  })
  await flush()

  document.querySelector<HTMLButtonElement>('[data-action="add-server"]')!.click()
  typeInto("server-url", "localhost:4097/")
  submitForm()
  await waitFor(() => !!document.querySelector('[data-slot="server-form-error"]'))

  expect(changes).toHaveLength(0)
  expect(document.querySelector('[data-slot="server-form-error"]')?.textContent).toBe(
    settingsServersT("form.unreachable"),
  )
  expect(document.querySelector<HTMLInputElement>('[data-action="server-url"]')?.value).toBe("localhost:4097/")
})

test("all buttons are disabled while a switch is in flight and re-enable after it settles", async () => {
  let release!: () => void
  mount({
    connections: [connection("https://a.example.test"), connection("https://b.example.test")],
    activeKey: "https://a.example.test",
    onChange: async () => {},
    onActivate: () =>
      new Promise<void>((resolve) => {
        release = resolve
      }),
    checkHealth: async () => true,
  })
  await flush()

  row("https://b.example.test")!.querySelector<HTMLButtonElement>('[data-action="activate-server"]')!.click()
  await flush()

  const buttons = [...document.querySelectorAll<HTMLButtonElement>("button")]
  expect(buttons.length).toBeGreaterThan(0)
  expect(buttons.every((button) => button.disabled)).toBe(true)
  expect(row("https://b.example.test")?.textContent).toContain(settingsServersT("action.activating"))

  release()
  await waitFor(() => [...document.querySelectorAll<HTMLButtonElement>("button")].some((button) => !button.disabled))
})

test("a failed switch shows the error, keeps the current server and re-enables the buttons", async () => {
  mount({
    connections: [connection("https://a.example.test"), connection("https://b.example.test")],
    activeKey: "https://a.example.test",
    onChange: async () => {},
    onActivate: async () => {
      throw new Error("offline")
    },
    checkHealth: async () => true,
  })
  await flush()

  row("https://b.example.test")!.querySelector<HTMLButtonElement>('[data-action="activate-server"]')!.click()
  await waitFor(() => !!document.querySelector('[data-slot="servers-error"]'))

  expect(document.querySelector('[data-slot="servers-error"]')?.textContent).toBe(
    settingsServersT("error.activate", { server: "b.example.test" }),
  )
  expect(row("https://a.example.test")?.getAttribute("data-current")).toBe("true")
  expect(row("https://b.example.test")?.getAttribute("data-current")).toBe("false")
  expect(
    row("https://b.example.test")!.querySelector<HTMLButtonElement>('[data-action="activate-server"]')!.disabled,
  ).toBe(false)
  expect(row("https://b.example.test")!.querySelector<HTMLButtonElement>('[data-action="edit-server"]')!.disabled).toBe(
    false,
  )
})

test("setting a default emits a new list and leaves the previous one untouched", async () => {
  const list = [connection("https://a.example.test", { default: true }), connection("https://b.example.test")]
  const changes: ServerConnectionEntry[][] = []
  mount({
    connections: list,
    activeKey: "https://a.example.test",
    onChange: async (next) => { changes.push(next) },
    onActivate: async () => {},
    checkHealth: async () => true,
  })
  await flush()

  row("https://b.example.test")!.querySelector<HTMLButtonElement>('[data-action="set-default-server"]')!.click()
  expect(changes).toHaveLength(1)
  expect(changes[0]?.map((entry) => [String(connectionKey(entry)), entry.default])).toEqual([
    ["https://a.example.test", false],
    ["https://b.example.test", true],
  ])
  expect(list[0]?.default).toBe(true)
  expect(list[1]?.default).toBeUndefined()
})

test("health polling runs every ten seconds and stops when the page unmounts", async () => {
  jest.useFakeTimers()
  let checks = 0
  const dispose = render(
    () => (
      <SettingsServers
        connections={[connection("https://a.example.test")]}
        activeKey="https://a.example.test"
        onChange={async () => {}}
        onActivate={async () => {}}
        checkHealth={async () => {
          checks++
          return true
        }}
      />
    ),
    document.body,
  )
  await flush()
  expect(checks).toBe(1)

  jest.advanceTimersByTime(9_999)
  await flush()
  expect(checks).toBe(1)

  jest.advanceTimersByTime(1)
  await flush()
  expect(checks).toBe(2)

  dispose()
  jest.advanceTimersByTime(20_000)
  await flush()
  expect(checks).toBe(2)
})

for (const editing of [false, true]) {
  test(`${editing ? "editing the current server" : "adding a server"} saves before activating`, async () => {
    const current = connection("https://old.example.test")
    const activated: ServerConnectionEntry[] = []
    const writes: ServerConnectionEntry[][] = []
    let finishSave!: () => void
    mount({
      connections: [current],
      activeKey: connectionKey(current),
      onChange: (next) => {
        writes.push(next)
        return new Promise<void>((resolve) => { finishSave = resolve })
      },
      onActivate: async (conn) => { activated.push(conn) },
      checkHealth: async () => true,
    })
    document.querySelector<HTMLButtonElement>(`[data-action="${editing ? "edit-server" : "add-server"}"]`)!.click()
    typeInto("server-url", "https://new.example.test")
    submitForm()

    await waitFor(() => writes.length > 0)
    expect(writes).toEqual([editing ? [connection("https://new.example.test")] : [current, connection("https://new.example.test")]])
    expect(activated).toEqual([])
    expect(document.querySelector<HTMLButtonElement>('[data-action="submit-server"]')?.disabled).toBe(true)
    submitForm()
    expect(writes).toHaveLength(1)

    finishSave()
    await waitFor(() => activated.length > 0)
    expect(activated).toEqual([connection("https://new.example.test")])
    expect(document.querySelector('[data-slot="server-form"]')).toBeNull()
  })
}

test("a failed save keeps the form and connection and never activates", async () => {
  const current = connection("https://old.example.test")
  const activated: ServerConnectionEntry[] = []
  mount({
    connections: [current],
    activeKey: connectionKey(current),
    onChange: async () => { throw new Error("cannot write") },
    onActivate: async (conn) => { activated.push(conn) },
    checkHealth: async () => true,
  })
  document.querySelector<HTMLButtonElement>('[data-action="add-server"]')!.click()
  typeInto("server-url", "https://new.example.test")
  submitForm()

  await waitFor(() => !!document.querySelector('[data-slot="server-form-error"]'))
  expect(document.querySelector('[data-slot="server-form-error"]')?.textContent).toBe(settingsServersT("error.save"))
  expect(document.querySelector<HTMLInputElement>('[data-action="server-url"]')?.value).toBe("https://new.example.test")
  expect(row(connectionKey(current))?.getAttribute("data-current")).toBe("true")
  expect(document.querySelector<HTMLButtonElement>('[data-action="submit-server"]')?.disabled).toBe(false)
  expect(activated).toEqual([])
})
