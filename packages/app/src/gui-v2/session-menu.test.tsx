import { expect, test } from "bun:test"
import type { OpencodeClient, Session } from "@redcode-ai/sdk/v2/client"
import { render } from "solid-js/web"
import { SessionMenu } from "./session-menu"

const directory = "C:/RedCode/SmokeProject"

type Call = { kind: "update"; title: string } | { kind: "share" } | { kind: "unshare" } | { kind: "delete" }

function session(overrides: Partial<{ share: { url: string } }> = {}) {
  return { id: "ses_menu", title: "Old title", time: { created: 1, updated: 1 }, ...overrides } as unknown as Session
}

function menuClient(options: { calls: Call[]; fail?: Call["kind"]; url?: string }) {
  const reject = () => Promise.reject(new Error("nope"))
  const client = {
    session: {
      update: async (params: { title: string }) => {
        options.calls.push({ kind: "update", title: params.title })
        return options.fail === "update" ? reject() : { data: session() }
      },
      share: async () => {
        options.calls.push({ kind: "share" })
        return options.fail === "share"
          ? reject()
          : { data: session({ share: { url: options.url ?? "https://x/s/1" } }) }
      },
      unshare: async () => {
        options.calls.push({ kind: "unshare" })
        return options.fail === "unshare" ? reject() : { data: session() }
      },
      delete: async () => {
        options.calls.push({ kind: "delete" })
        return options.fail === "delete" ? reject() : { data: true }
      },
    },
  } as unknown as OpencodeClient
  return client
}

async function waitFor(assertion: () => boolean, label: string) {
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    if (assertion()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`timed out: ${label}`)
}

function mount(input: {
  client: OpencodeClient
  row?: Session
  onRenamed?: (title: string) => void
  onDeleted?: () => void
}) {
  const root = document.createElement("div")
  document.body.append(root)
  const dispose = render(
    () => (
      <SessionMenu
        client={input.client}
        directory={directory}
        session={input.row ?? session()}
        onRenamed={input.onRenamed ?? (() => {})}
        onDeleted={input.onDeleted ?? (() => {})}
      />
    ),
    root,
  )
  return { root, dispose }
}

test("renaming sends the new title and reports it to the host", async () => {
  const calls: Call[] = []
  const renamed: string[] = []
  const view = mount({ client: menuClient({ calls }), onRenamed: (title) => renamed.push(title) })
  try {
    view.root.querySelector<HTMLButtonElement>('[data-action="session-menu"]')!.click()
    await waitFor(() => !!view.root.querySelector('[data-action="session-rename"]'), "menu open")
    view.root.querySelector<HTMLButtonElement>('[data-action="session-rename"]')!.click()
    await waitFor(() => !!view.root.querySelector('[data-slot="session-rename-input"]'), "rename form")
    const input = view.root.querySelector<HTMLInputElement>('[data-slot="session-rename-input"]')!
    input.value = "xuan"
    input.dispatchEvent(new Event("input", { bubbles: true }))
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    expect(input.isConnected).toBe(true)
    input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
    expect(calls).toHaveLength(0)
    input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }))
    input.value = "  New title  "
    input.dispatchEvent(new Event("input", { bubbles: true }))
    view.root.querySelector<HTMLButtonElement>('[data-action="session-rename-save"]')!.click()
    await waitFor(() => calls.length === 1, "update call")
    expect(calls[0]).toEqual({ kind: "update", title: "New title" })
    await waitFor(() => renamed[0] === "New title", "host notified")
    // 保存后菜单收起。
    expect(view.root.querySelector('[data-action="session-rename"]')).toBeNull()
  } finally {
    view.dispose()
  }
})

test("sharing shows and copies the link, and the next click stops sharing", async () => {
  const calls: Call[] = []
  const view = mount({ client: menuClient({ calls, url: "https://example.test/s/abc" }) })
  try {
    view.root.querySelector<HTMLButtonElement>('[data-action="session-menu"]')!.click()
    await waitFor(() => !!view.root.querySelector('[data-action="session-share"]'), "menu open")
    view.root.querySelector<HTMLButtonElement>('[data-action="session-share"]')!.click()
    expect(calls).toHaveLength(0)
    view.root.querySelector<HTMLButtonElement>('[data-action="confirm-share"]')!.click()
    await waitFor(() => calls.length === 1, "share call")
    expect(calls[0]!.kind).toBe("share")
    await waitFor(() => !!view.root.querySelector('[data-slot="session-share-link"]'), "link shown")
    expect(view.root.querySelector('[data-slot="session-share-link"]')!.textContent).toContain(
      "https://example.test/s/abc",
    )
  } finally {
    view.dispose()
  }

  const sharedCalls: Call[] = []
  const shared = mount({
    client: menuClient({ calls: sharedCalls }),
    row: session({ share: { url: "https://x/s/1" } }),
  })
  try {
    shared.root.querySelector<HTMLButtonElement>('[data-action="session-menu"]')!.click()
    await waitFor(() => !!shared.root.querySelector('[data-action="session-share"]'), "menu open")
    shared.root.querySelector<HTMLButtonElement>('[data-action="session-share"]')!.click()
    await waitFor(() => sharedCalls.length === 1, "unshare call")
    expect(sharedCalls[0]!.kind).toBe("unshare")
  } finally {
    shared.dispose()
  }
})

test("deleting needs a second click before it calls the server", async () => {
  const calls: Call[] = []
  let deleted = 0
  const view = mount({ client: menuClient({ calls }), onDeleted: () => (deleted += 1) })
  try {
    view.root.querySelector<HTMLButtonElement>('[data-action="session-menu"]')!.click()
    await waitFor(() => !!view.root.querySelector('[data-action="session-delete"]'), "menu open")
    const remove = view.root.querySelector<HTMLButtonElement>('[data-action="session-delete"]')!
    remove.click()
    await waitFor(() => remove.hasAttribute("data-confirm"), "confirm state")
    expect(calls).toHaveLength(0)
    remove.click()
    await waitFor(() => calls.length === 1, "delete call")
    expect(calls[0]!.kind).toBe("delete")
    await waitFor(() => deleted === 1, "host notified")
  } finally {
    view.dispose()
  }
})

test("a lost delete acknowledgement probes only the original session and never deletes again", async () => {
  const calls: Call[] = []
  const reads: string[] = []
  const client = menuClient({ calls, fail: "delete" })
  client.session.get = async params => {
    reads.push(params.sessionID)
    throw Object.assign(new Error("gone"), { status: 404 })
  }
  let deleted = 0
  const view = mount({ client, onDeleted: () => deleted++ })
  try {
    view.root.querySelector<HTMLButtonElement>('[data-action="session-menu"]')!.click()
    await waitFor(() => !!view.root.querySelector('[data-action="session-delete"]'), "open")
    const remove = view.root.querySelector<HTMLButtonElement>('[data-action="session-delete"]')!
    remove.click()
    await waitFor(() => remove.hasAttribute("data-confirm"), "confirm")
    remove.click()
    await waitFor(() => deleted === 1, "reconciliation")
    expect(calls).toEqual([{ kind: "delete" }])
    expect(reads).toEqual(["ses_menu"])
  } finally { view.dispose() }
})

test("a rejected delete keeps the session and shows why", async () => {
  const calls: Call[] = []
  let deleted = 0
  const view = mount({
    client: menuClient({ calls, fail: "delete" }),
    onDeleted: () => (deleted += 1),
  })
  try {
    view.root.querySelector<HTMLButtonElement>('[data-action="session-menu"]')!.click()
    await waitFor(() => !!view.root.querySelector('[data-action="session-delete"]'), "menu open")
    const remove = view.root.querySelector<HTMLButtonElement>('[data-action="session-delete"]')!
    remove.click()
    await waitFor(() => remove.hasAttribute("data-confirm"), "confirm state")
    remove.click()
    await waitFor(() => !!view.root.querySelector('[data-slot="session-menu-error"]'), "error shown")
    expect(deleted).toBe(0)
    // 失败后回到未确认态，避免下次误删。
    expect(remove.hasAttribute("data-confirm")).toBe(false)
  } finally {
    view.dispose()
  }
})
