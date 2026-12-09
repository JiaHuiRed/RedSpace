import { afterEach, expect, test } from "bun:test"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { render } from "solid-js/web"
import { SettingsService } from "./workspace-settings-service"
import { settingsServiceT } from "./workspace-settings-service.strings"

// 服务页：版本与健康只读；升级点一次，重启要二次确认；诊断清单默认收起。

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

function mount(client: OpencodeClient, directory?: string) {
  cleanups.push(render(() => <SettingsService client={client} directory={directory} />, document.body))
}

function value(section: string) {
  return document.querySelector(`[data-service="${section}"] .gui-v2-settings-row-value`)?.textContent ?? ""
}

test("version and health come from the health endpoint and refresh rereads it", async () => {
  let reads = 0
  const client = {
    global: {
      health: async () => {
        reads++
        return { data: { healthy: true as const, version: "1.2.3" } }
      },
    },
    lsp: { status: async () => ({ data: [] }) },
    formatter: { status: async () => ({ data: [] }) },
  } as unknown as OpencodeClient

  mount(client)
  await waitFor(() => value("version") === "1.2.3")
  expect(value("health")).toBe(settingsServiceT("status.healthy"))

  document.querySelector<HTMLButtonElement>('[data-action="refresh-service-status"]')!.click()
  await waitFor(() => reads === 2)
})

test("a successful upgrade reports the new version and rereads the status", async () => {
  const upgrades: unknown[] = []
  const client = {
    global: {
      health: async () => ({ data: { healthy: true as const, version: "1.2.3" } }),
      upgrade: async (payload: unknown) => {
        upgrades.push(payload)
        return { data: { success: true as const, version: "1.3.0" } }
      },
    },
    lsp: { status: async () => ({ data: [] }) },
    formatter: { status: async () => ({ data: [] }) },
  } as unknown as OpencodeClient

  mount(client)
  await waitFor(() => value("version") === "1.2.3")
  document.querySelector<HTMLButtonElement>('[data-action="upgrade-server"]')!.click()

  await waitFor(() => !!document.querySelector('[data-slot="service-note"]'))
  expect(upgrades).toEqual([{}])
  expect(document.querySelector('[data-slot="service-note"]')?.textContent).toBe(
    settingsServiceT("upgrade.done", { version: "1.3.0" }),
  )
})

test("a failed upgrade surfaces the server error", async () => {
  const client = {
    global: {
      health: async () => ({ data: { healthy: true as const, version: "1.2.3" } }),
      upgrade: async () => ({ error: { success: false, error: "Unknown installation method" } }),
    },
    lsp: { status: async () => ({ data: [] }) },
    formatter: { status: async () => ({ data: [] }) },
  } as unknown as OpencodeClient

  mount(client)
  await waitFor(() => value("version") === "1.2.3")
  document.querySelector<HTMLButtonElement>('[data-action="upgrade-server"]')!.click()

  await waitFor(() => !!document.querySelector('[data-slot="service-note"]'))
  expect(document.querySelector('[data-slot="service-note"]')?.getAttribute("data-tone")).toBe("warn")
  expect(document.querySelector('[data-slot="service-note"]')?.textContent).toBe(
    settingsServiceT("upgrade.failed", { error: "Unknown installation method" }),
  )
})

test("restarting the instance needs a second click and passes the directory", async () => {
  const disposals: unknown[] = []
  const client = {
    global: { health: async () => ({ data: { healthy: true as const, version: "1.2.3" } }) },
    instance: {
      dispose: async (params: unknown) => {
        disposals.push(params)
        return { data: true }
      },
    },
    lsp: { status: async () => ({ data: [] }) },
    formatter: { status: async () => ({ data: [] }) },
  } as unknown as OpencodeClient

  mount(client, "C:\\repo")
  await waitFor(() => value("version") === "1.2.3")
  document.querySelector<HTMLButtonElement>('[data-action="restart-instance"]')!.click()
  expect(disposals.length).toBe(0)

  document.querySelector<HTMLButtonElement>('[data-action="confirm-restart-instance"]')!.click()
  await waitFor(() => disposals.length === 1)
  expect(disposals[0]).toEqual({ directory: "C:\\repo" })
  await waitFor(() => document.querySelector('[data-slot="service-note"]')?.textContent === settingsServiceT("restart.done"))
})

test("diagnostics list counts and stay collapsed", async () => {
  const client = {
    global: { health: async () => ({ data: { healthy: true as const, version: "1.2.3" } }) },
    lsp: { status: async () => ({ data: [{ id: "ts", name: "typescript", root: "C:\\repo", status: "connected" as const }] }) },
    formatter: {
      status: async () => ({ data: [{ name: "prettier", extensions: [".ts"], enabled: true }] }),
    },
  } as unknown as OpencodeClient

  mount(client)
  await waitFor(() => document.querySelectorAll('[data-slot="diagnostics"][data-state="ready"]').length === 2)
  const summary = (kind: string) =>
    document.querySelector(`[data-slot="diagnostics"][data-kind="${kind}"] > summary`)?.textContent ?? ""
  expect(summary("lsp")).toContain("1")
  expect(summary("formatter")).toContain("1")
  expect(document.querySelector('[data-slot="diagnostics"][data-kind="lsp"]')?.hasAttribute("open")).toBe(false)
})

test("missing diagnostic endpoints do not break the page", async () => {
  const client = {
    global: { health: async () => ({ data: { healthy: true as const, version: "1.2.3" } }) },
  } as unknown as OpencodeClient

  mount(client)
  await waitFor(() => value("version") === "1.2.3")
  expect(document.querySelectorAll('[data-slot="diagnostics"][data-state="failed"]').length).toBe(2)
})
