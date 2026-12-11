import { expect, test } from "bun:test"
import { createSignal, type JSX } from "solid-js"
import { render } from "solid-js/web"
import { SessionSoul, type SessionSoulClient, type SessionSoulSummary } from "./session-soul"

import { soulRoster } from "./soul-roster"
const souls: SessionSoulSummary[] = [
  { id: "karina", name: "Karina", displayName: "柳智敏", commitPrefix: "Karina", description: "precise and calm" },
  { id: "yuqi", name: "Yuqi", displayName: "宋雨琦", commitPrefix: "Yuqi" },
  { id: "bound", name: "Bound", displayName: "伙伴", commitPrefix: "Bound" },
]

type FakeInput = {
  souls?: SessionSoulSummary[] | (() => Promise<SessionSoulSummary[]>)
  companions?: { soulID: string }[] | (() => Promise<{ soulID: string }[]>)
  soulError?: boolean
  companionError?: boolean
}

type FakeClient = SessionSoulClient & { calls: { souls: number; companions: number } }

function fakeClient(input: FakeInput = {}): FakeClient {
  const calls = { souls: 0, companions: 0 }
  const readSouls = async () => (typeof input.souls === "function" ? await input.souls() : (input.souls ?? souls))
  const readCompanions = async () =>
    typeof input.companions === "function" ? await input.companions() : (input.companions ?? [{ soulID: "bound" }])
  return {
    calls,
    soul: {
      list: async () => {
        calls.souls++
        if (input.soulError) throw new Error("list failed")
        return { data: await readSouls() }
      },
    },
    companion: {
      list: async () => {
        calls.companions++
        if (input.companionError) throw new Error("companion list failed")
        return { data: await readCompanions() }
      },
    },
  } as unknown as FakeClient
}

function mount(element: () => JSX.Element) {
  const root = document.createElement("div")
  document.body.append(root)
  const dispose = render(element, root)
  return {
    root,
    dispose: () => {
      dispose()
      root.remove()
    },
  }
}

async function waitFor(assertion: () => boolean, label: string) {
  const deadline = Date.now() + 4000
  while (Date.now() < deadline) {
    if (assertion()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`timed out waiting for ${label}`)
}

const soulRoot = (root: HTMLElement) => root.querySelector('[data-component="session-soul"]') as HTMLElement
const trigger = (root: HTMLElement) => root.querySelector('[data-action="choose-soul"]') as HTMLButtonElement
const option = (root: HTMLElement, id: string) =>
  root.querySelector(`[data-soul-id="${id}"]`) as HTMLButtonElement | null
const defaultOption = (root: HTMLElement) => root.querySelector("[data-soul-default]") as HTMLButtonElement | null
const popover = (root: HTMLElement) => root.querySelector('[data-slot="soul-popover"]')

async function open(root: HTMLElement) {
  trigger(root).click()
  await waitFor(() => !!popover(root), "soul popover")
}

function key(element: Element, value: string) {
  element.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true }))
}

test("draft mode lists the Code roster without guessing a default identity", async () => {
  const client = fakeClient()
  const view = mount(() => <SessionSoul client={client} />)
  try {
    await waitFor(() => client.calls.souls === 1, "soul list request")
    expect(soulRoot(view.root).getAttribute("data-soul-mode")).toBe("draft")
    expect(soulRoot(view.root).getAttribute("data-soul-current")).toBe("")
    expect(trigger(view.root).textContent).toContain("Soul")
    expect(trigger(view.root).textContent).not.toContain("宋雨琦")
    expect(trigger(view.root).textContent).not.toContain("柳智敏")
    expect(view.root.querySelector('[data-action="choose-agent"]')).toBeNull()

    await open(view.root)
    await waitFor(() => !!option(view.root, "karina"), "eligible options")
    // A companion profile with the same ID does not remove the Code Soul.
    expect(
      Array.from(view.root.querySelectorAll("[data-soul-id]")).map((element) => element.getAttribute("data-soul-id")),
    ).toEqual(["karina", "yuqi", "bound"])
    expect(option(view.root, "karina")!.textContent).toContain("柳智敏")
    expect(option(view.root, "yuqi")!.textContent).toContain("宋雨琦")
    expect(option(view.root, "bound")!.textContent).toContain("伙伴")
    expect(defaultOption(view.root)!.getAttribute("aria-selected")).toBe("true")
    expect(option(view.root, "karina")!.getAttribute("aria-selected")).toBe("false")
    expect(client.calls).toEqual({ souls: 1, companions: 0 })
  } finally {
    view.dispose()
  }
})

test("a Soul known to the companion list stays selectable for Code", async () => {
  const [current, setCurrent] = createSignal<string | undefined>()
  const client = fakeClient({ companions: [{ soulID: "karina" }] })
  const view = mount(() => <SessionSoul client={client} current={current()} onChange={setCurrent} />)
  try {
    await open(view.root)
    await waitFor(() => !!option(view.root, "karina"), "same-ID option")
    option(view.root, "karina")!.click()
    await waitFor(() => current() === "karina", "same-ID choice")
    expect(trigger(view.root).textContent).toContain("柳智敏")
    expect(client.calls.companions).toBe(0)
  } finally {
    view.dispose()
  }
})

test("explicit choices update the controlled value; the default row clears it", async () => {
  const [current, setCurrent] = createSignal<string | undefined>()
  const changes: Array<string | undefined> = []
  const view = mount(() => (
    <SessionSoul
      client={fakeClient()}
      current={current()}
      onChange={(id) => {
        changes.push(id)
        setCurrent(id)
      }}
    />
  ))
  try {
    await open(view.root)
    await waitFor(() => !!option(view.root, "karina"), "eligible options")

    option(view.root, "karina")!.click()
    await waitFor(() => current() === "karina", "explicit choice")
    expect(changes).toEqual(["karina"])
    expect(soulRoot(view.root).getAttribute("data-soul-current")).toBe("karina")
    expect(trigger(view.root).textContent).toContain("柳智敏")
    expect(popover(view.root)).toBeNull()

    await open(view.root)
    await waitFor(() => !!option(view.root, "karina"), "reopened options")
    expect(option(view.root, "karina")!.getAttribute("aria-selected")).toBe("true")
    expect(defaultOption(view.root)!.getAttribute("aria-selected")).toBe("false")

    defaultOption(view.root)!.click()
    await waitFor(() => current() === undefined, "cleared to default")
    expect(changes).toEqual(["karina", undefined])
    expect(soulRoot(view.root).getAttribute("data-soul-current")).toBe("")
    expect(trigger(view.root).textContent).not.toContain("柳智敏")
  } finally {
    view.dispose()
  }
})

test("the local write is synchronous, so the next send already sees the choice", async () => {
  const [current, setCurrent] = createSignal<string | undefined>()
  const observed: Array<string | undefined> = []
  const view = mount(() => (
    <SessionSoul
      client={fakeClient()}
      current={current()}
      onChange={(id) => {
        setCurrent(id)
        observed.push(current())
      }}
    />
  ))
  try {
    await open(view.root)
    await waitFor(() => !!option(view.root, "karina"), "eligible options")
    option(view.root, "karina")!.click()
    expect(observed).toEqual(["karina"])
    expect(current()).toBe("karina")
    expect(popover(view.root)).toBeNull()
    expect(trigger(view.root).textContent).toContain("柳智敏")
  } finally {
    view.dispose()
  }
})

test("an existing session is locked to its pinned Soul and explains why", async () => {
  let changes = 0
  const view = mount(() => (
    <SessionSoul
      client={fakeClient()}
      sessionID="ses_locked"
      current="karina"
      onChange={() => {
        changes++
      }}
    />
  ))
  try {
    await waitFor(() => trigger(view.root).textContent?.includes("柳智敏") ?? false, "pinned Soul name")
    expect(soulRoot(view.root).getAttribute("data-soul-mode")).toBe("locked")
    expect(soulRoot(view.root).getAttribute("data-soul-current")).toBe("karina")
    expect(trigger(view.root).hasAttribute("data-locked")).toBe(true)
    expect(trigger(view.root).getAttribute("aria-haspopup")).toBe("dialog")

    await open(view.root)
    await waitFor(() => !!view.root.querySelector('[data-slot="soul-locked"]'), "lock explanation")
    expect(view.root.querySelector("[data-soul-id]")).toBeNull()
    // A locked session never exposes the draft's clear/change row.
    expect(defaultOption(view.root)).toBeNull()
    const locked = view.root.querySelector('[data-slot="soul-locked"]')!
    expect(locked.getAttribute("data-soul-bound-id")).toBe("karina")
    expect(locked.textContent?.length).toBeGreaterThan(20)
    expect(changes).toBe(0)
  } finally {
    view.dispose()
  }
})

test("a locked session without a stored Soul stays unbound and cannot be changed", async () => {
  const view = mount(() => <SessionSoul client={fakeClient()} sessionID="ses_legacy" />)
  try {
    await waitFor(() => soulRoot(view.root).getAttribute("data-soul-mode") === "locked", "locked mode")
    expect(soulRoot(view.root).getAttribute("data-soul-current")).toBe("")
    await open(view.root)
    await waitFor(() => !!view.root.querySelector('[data-slot="soul-locked"]'), "lock explanation")
    expect(view.root.querySelector('[data-slot="soul-locked"]')!.getAttribute("data-soul-bound-id")).toBe("")
    expect(view.root.querySelector("[data-soul-id]")).toBeNull()
    // A locked session never exposes the draft's clear/change row.
    expect(defaultOption(view.root)).toBeNull()
  } finally {
    view.dispose()
  }
})

test("keyboard navigation, Enter selection, and Escape focus restore", async () => {
  const [current, setCurrent] = createSignal<string | undefined>()
  const view = mount(() => <SessionSoul client={fakeClient()} current={current()} onChange={setCurrent} />)
  try {
    trigger(view.root).focus()
    key(trigger(view.root), "ArrowDown")
    await waitFor(() => document.activeElement === defaultOption(view.root), "default row focus")
    key(defaultOption(view.root)!, "ArrowDown")
    expect(document.activeElement).toBe(option(view.root, "karina"))
    key(option(view.root, "karina")!, "End")
    // "bound" is a Code Soul now; the companion list no longer removes it.
    expect(document.activeElement).toBe(option(view.root, "bound"))
    key(option(view.root, "bound")!, "Home")
    expect(document.activeElement).toBe(defaultOption(view.root))

    key(defaultOption(view.root)!, "Enter")
    await waitFor(() => !popover(view.root), "closed after Enter")
    expect(current()).toBeUndefined()

    key(trigger(view.root), "ArrowDown")
    await waitFor(() => document.activeElement === defaultOption(view.root), "reopened default focus")
    key(defaultOption(view.root)!, "ArrowDown")
    key(option(view.root, "karina")!, "Enter")
    await waitFor(() => current() === "karina", "keyboard selection")
    expect(trigger(view.root).textContent).toContain("柳智敏")

    key(trigger(view.root), "ArrowDown")
    await waitFor(() => document.activeElement === option(view.root, "karina"), "selected row focus")
    key(option(view.root, "karina")!, "Escape")
    await waitFor(() => !popover(view.root), "closed after Escape")
    await waitFor(() => document.activeElement === trigger(view.root), "trigger focus restored")
  } finally {
    view.dispose()
  }
})

test("a synchronous host rejection keeps the previous selection and reports it", async () => {
  const [current] = createSignal<string | undefined>("yuqi")
  const view = mount(() => (
    <SessionSoul
      client={fakeClient()}
      current={current()}
      onChange={() => {
        throw new Error("host refused")
      }}
    />
  ))
  try {
    await waitFor(() => trigger(view.root).textContent?.includes("宋雨琦") ?? false, "initial choice")
    await open(view.root)
    await waitFor(() => !!option(view.root, "karina"), "eligible options")
    option(view.root, "karina")!.click()
    await waitFor(() => !!view.root.querySelector('[data-slot="soul-change-error"]'), "change error")
    expect(current()).toBe("yuqi")
    expect(trigger(view.root).textContent).toContain("宋雨琦")
    expect(option(view.root, "karina")!.getAttribute("aria-selected")).toBe("false")
    expect(option(view.root, "yuqi")!.getAttribute("aria-selected")).toBe("true")
  } finally {
    view.dispose()
  }
})

test("load failures are explicit and retry restores the list", async () => {
  let attempts = 0
  const client = fakeClient({
    souls: async () => {
      attempts++
      if (attempts === 1) throw new Error("list failed")
      return souls
    },
  })
  const view = mount(() => <SessionSoul client={client} />)
  try {
    await open(view.root)
    await waitFor(() => !!view.root.querySelector('[data-slot="soul-load-error"]'), "load error")
    expect(view.root.querySelector("[data-soul-id]")).toBeNull()

    ;(view.root.querySelector('[data-action="retry-soul"]') as HTMLButtonElement).click()
    await waitFor(() => !!option(view.root, "karina"), "retried options")
  } finally {
    view.dispose()
  }
})

test("a companion list failure never affects the Code roster", async () => {
  const client = fakeClient({ companionError: true })
  const view = mount(() => <SessionSoul client={client} />)
  try {
    await open(view.root)
    await waitFor(() => !!option(view.root, "karina"), "Code roster")
    expect(view.root.querySelector('[data-slot="soul-load-error"]')).toBeNull()
    expect(option(view.root, "bound")).not.toBeNull()
    expect(client.calls).toEqual({ souls: 1, companions: 0 })
  } finally {
    view.dispose()
  }
})

test("an empty Code roster stays explicit instead of inventing an identity", async () => {
  const view = mount(() => <SessionSoul client={fakeClient({ souls: [] })} />)
  try {
    await open(view.root)
    await waitFor(() => !!view.root.querySelector('[data-slot="soul-empty"]'), "empty state")
    expect(view.root.querySelector("[data-soul-id]")).toBeNull()
    // The default row is the only option, and it is already the server default.
    expect(defaultOption(view.root)).not.toBeNull()
    expect(defaultOption(view.root)!.getAttribute("aria-selected")).toBe("true")
  } finally {
    view.dispose()
  }
})

test("a stale draft Soul stays clearable when the Code roster is empty", async () => {
  const [current, setCurrent] = createSignal<string | undefined>("ghost")
  const changes: Array<string | undefined> = []
  const view = mount(() => (
    <SessionSoul
      client={fakeClient({ souls: [] })}
      current={current()}
      onChange={(id) => {
        changes.push(id)
        setCurrent(id)
      }}
    />
  ))
  try {
    await waitFor(() => trigger(view.root).textContent?.includes("ghost") ?? false, "stale identity")
    await open(view.root)
    await waitFor(() => !!view.root.querySelector('[data-slot="soul-empty"]'), "empty roster")
    // The stale identity is called out and is not silently replaced while the draft is open.
    expect(view.root.querySelector('[data-slot="soul-unavailable"]')).not.toBeNull()
    expect(option(view.root, "ghost")).toBeNull()
    // Same default row and list keyboard path as a populated roster.
    await waitFor(() => document.activeElement === defaultOption(view.root), "default row focus")
    expect(defaultOption(view.root)!.getAttribute("aria-selected")).toBe("false")

    defaultOption(view.root)!.click()
    await waitFor(() => current() === undefined, "cleared stale Soul")
    expect(changes).toEqual([undefined])
    expect(soulRoot(view.root).getAttribute("data-soul-current")).toBe("")
    expect(popover(view.root)).toBeNull()

    // Reopening an empty roster now shows the server default with no stale warning.
    await open(view.root)
    await waitFor(() => !!defaultOption(view.root), "default row after clearing")
    expect(defaultOption(view.root)!.getAttribute("aria-selected")).toBe("true")
    expect(view.root.querySelector('[data-slot="soul-unavailable"]')).toBeNull()
    expect(view.root.querySelector('[data-slot="soul-empty"]')).not.toBeNull()
  } finally {
    view.dispose()
  }
})

test("a stored Soul missing from the roster is called out instead of silently replaced", async () => {
  const view = mount(() => <SessionSoul client={fakeClient()} current="removed" onChange={() => {}} />)
  try {
    await waitFor(() => trigger(view.root).textContent?.includes("removed") ?? false, "missing identity")
    await open(view.root)
    await waitFor(() => !!view.root.querySelector('[data-slot="soul-unavailable"]'), "unavailable warning")
    expect(view.root.querySelector('[data-soul-id="removed"]')).toBeNull()
    expect(soulRoot(view.root).getAttribute("data-soul-current")).toBe("removed")
  } finally {
    view.dispose()
  }
})

test("switching away mid-load shares the same request, and a new connection has its own roster", async () => {
  let finish!: (value: SessionSoulSummary[]) => void
  const client = fakeClient({ souls: () => new Promise((resolve) => { finish = resolve }) })
  const first = mount(() => <SessionSoul client={client} current="karina" />)
  await waitFor(() => client.calls.souls === 1, "first request")
  first.dispose()

  const second = mount(() => <SessionSoul client={client} current="yuqi" />)
  const other = fakeClient({ souls: [{ ...souls[1]!, displayName: "Other connection" }] })
  const isolated = mount(() => <SessionSoul client={other} current="yuqi" />)
  try {
    finish(souls)
    await waitFor(() => trigger(second.root).textContent?.includes("宋雨琦") === true, "shared roster")
    await waitFor(() => trigger(isolated.root).textContent?.includes("Other connection") === true, "isolated roster")
    expect(client.calls).toEqual({ souls: 1, companions: 0 })
    expect(other.calls).toEqual({ souls: 1, companions: 0 })
  } finally {
    second.dispose()
    isolated.dispose()
  }
})

test("roster invalidation refreshes the shared Soul list without accepting an older response", async () => {
  let finish!: (value: SessionSoulSummary[]) => void
  let first = true
  const refreshed = souls.map((soul) => (soul.id === "karina" ? { ...soul, displayName: "新名字" } : soul))
  const client = fakeClient({
    souls: () => {
      if (!first) return Promise.resolve(refreshed)
      first = false
      return new Promise((resolve) => {
        finish = resolve
      })
    },
  })
  const view = mount(() => <SessionSoul client={client} current="karina" />)
  try {
    await waitFor(() => client.calls.souls === 1, "first roster request")
    soulRoster(client).invalidate()
    await waitFor(() => client.calls.souls === 2, "refreshed roster request")
    await waitFor(() => trigger(view.root).textContent?.includes("新名字") ?? false, "refreshed identity")
    // The stale first response cannot overwrite the refreshed roster.
    finish(souls)
    await Promise.resolve()
    expect(trigger(view.root).textContent).toContain("新名字")
    expect(soulRoster(client).souls.peek()?.find((soul) => soul.id === "karina")?.displayName).toBe("新名字")
    expect(client.calls.companions).toBe(0)
  } finally {
    view.dispose()
  }
})
