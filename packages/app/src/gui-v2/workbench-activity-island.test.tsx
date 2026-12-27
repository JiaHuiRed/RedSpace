import { createSessionTrail } from "./session-trail"
import { afterEach, expect, test } from "bun:test"
import type { Session } from "@redcode-ai/sdk/v2/client"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import { rankSessionTitles } from "./workspace-sessions"
import { ActivityIsland, type IslandSessions } from "./workbench-activity-island"
import type { Collection } from "./workbench-home-data"
import { createReaderActivity, ReaderActivityContext } from "./workspace-pet"

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.replaceChildren()
})

function session(index: number): Session {
  return {
    id: `ses_${index}`,
    title: index === 20 ? "Late Match" : `Session ${index}`,
    directory: "/dev/workbench",
    projectID: "proj_1",
    time: { created: 1, updated: 2 },
  } as Session
}

test("the portrait follows the current reader before opening the project list and clears stale poses", () => {
  const [id, setID] = createSignal("a")
  const [busy, setBusy] = createSignal(false)
  const [reply, announce] = createSignal<Pick<Session, "title">>()
  const reader = createReaderActivity(id)
  const retire = reader.bind(() => ({ sessionID: "a", directory: "/proj", status: { type: busy() ? "busy" : "idle" } }))
  dispose = render(() => (
    <ReaderActivityContext.Provider value={reader}>
      <ActivityIsland reply={reply()} />
    </ReaderActivityContext.Provider>
  ), document.body)
  const pose = () => document.querySelector<HTMLElement>(".workbench-island .bean-duo")?.dataset.pose
  expect(pose()).toBe("sleep")
  setBusy(true)
  expect(pose()).toBe("keys")
  setID("b")
  expect(pose()).toBe("sleep")
  const disconnect = reader.bind(() => ({ sessionID: "b", directory: "/proj", permissions: [{ id: "p", permission: "edit" }] }))
  retire()
  expect(pose()).toBe("book")
  disconnect()
  announce({ title: "Finished task" })
  expect(pose()).toBe("star")
  expect(document.querySelector(".island-notice")?.textContent).toContain("Finished task")
  document.querySelector<HTMLButtonElement>('[data-action="island-toggle"]')!.click()
  expect(document.querySelector(".island-notice")?.textContent).toBe("")
  document.querySelector<HTMLButtonElement>('[data-action="island-pat"]')!.click()
  expect(pose()).toBe("hug")
  document.querySelector<HTMLButtonElement>('[data-action="island-toggle"]')!.click()
  expect(pose()).toBe("sleep")
})

test("local title search ranks exact, prefix and substring matches without mutating the source", () => {
  const rows = ["meta red", "RED 2", "red", "Red 1", "other", "最初 Red", " RED "].map((title) => ({ title }))
  expect(rankSessionTitles(rows, "  ReD ").map((row) => row.title)).toEqual([
    "red", " RED ", "RED 2", "Red 1", "meta red", "最初 Red",
  ])
  expect(rankSessionTitles(rows, "  ")).toBe(rows)
  expect(rows[0]?.title).toBe("meta red")
})

test("local search shows explicit pagination, keeps focus through loading and retry, then returns to search", async () => {
  const [count, setCount] = createSignal(20)
  const [more, setMore] = createSignal(true)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal(false)
  const requests: Collection[] = []
  const props: IslandSessions = {
    projectID: "proj_1",
    onBrowse() {},
    rowsFor: (group) => group === "idle" ? Array.from({ length: count() }, (_, index) => session(index)) : [],
    phaseFor: () => "ready",
    waitingLabel: () => undefined,
    runningLabel: () => "",
    loadArchives() {},
    retryLive() {},
    busy: () => false,
    actionError: false,
    async onToggle() {},
    hasMore: (group) => group === "idle" && more(),
    loadingMore: (group) => group === "idle" && busy(),
    moreError: (group) => group === "idle" && error(),
    loadMore: (group) => {
      requests.push(group)
      setError(false)
      setBusy(true)
    },
  }
  dispose = render(() => <ActivityIsland sessions={props} />, document.body)
  const idle = document.querySelector<HTMLButtonElement>('[data-island-tab="idle"]')!
  const button = () => document.querySelector<HTMLButtonElement>('[data-action="island-load-more"]')!
  const rows = () => document.querySelectorAll(".workbench-island-row")
  expect(idle.querySelector("b")?.textContent).toBe("20+")
  expect(button()).toBeNull()
  idle.click()
  expect(rows()).toHaveLength(20)
  const list = document.querySelector(".workbench-island-list")!
  list.dispatchEvent(new Event("scroll"))
  const input = document.querySelector<HTMLInputElement>('[data-slot="island-search"]')!
  input.focus()
  input.value = "Late Match"
  input.dispatchEvent(new Event("input", { bubbles: true }))
  expect(rows()).toHaveLength(0)
  expect(requests).toEqual([])
  expect(button().dataset.group).toBe("idle")
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }))
  expect(document.activeElement).toBe(button())
  button().click()
  button().click()
  expect(requests).toEqual(["idle"])
  expect(button().getAttribute("aria-disabled")).toBe("true")
  expect(document.activeElement).toBe(button())
  setBusy(false)
  setError(true)
  expect(button().hasAttribute("data-page-error")).toBe(true)
  expect(document.activeElement).toBe(button())
  button().click()
  expect(requests).toEqual(["idle", "idle"])
  setCount(21)
  setMore(false)
  setBusy(false)
  await Promise.resolve()
  expect(rows()).toHaveLength(1)
  expect(document.activeElement).toBe(input)
  expect(button()).toBeNull()
  expect(idle.querySelector("b")?.textContent).toBe("21")
})

test("local marks move pinned rows above recent titles and clear unread only on open", () => {
  const [id, setID] = createSignal("ses_0")
  const rows = [session(0), session(1)]
  const model: IslandSessions = {
    projectID: "mark-test", get currentSessionID() { return id() },
    onBrowse() {}, rowsFor: (group) => group === "idle" ? rows : [], phaseFor: () => "ready",
    waitingLabel: () => undefined, runningLabel: () => "", loadArchives() {}, retryLive() {},
    busy: () => false, actionError: false, async onToggle() {},
  }
  dispose = render(() => <ActivityIsland serverKey="test" sessions={model} />, document.body)
  const idle = () => document.querySelector<HTMLButtonElement>('[data-island-tab="idle"]')!.click()
  idle()
  const mark = (kind: string) => document.querySelector<HTMLButtonElement>(
    '[data-session-id="ses_1"] [data-action="island-' + kind + '"]')!
  mark("pinned").click()
  expect(document.querySelector<HTMLElement>(".workbench-island-row")!.dataset.sessionId).toBe("ses_1")
  mark("unread").click()
  expect(mark("unread").getAttribute("aria-pressed")).toBe("true")
  setID("ses_1")
  idle()
  expect(mark("unread").getAttribute("aria-pressed")).toBe("false")
  mark("pinned").click()
})

test("session trail handles back, branching and a different server without retaining live readers", () => {
  const [key, setKey] = createSignal("one")
  const trail = createSessionTrail(key)
  trail.visit("#first")
  trail.visit("#second")
  expect(trail.target(-1)).toBe("#first")
  trail.go(-1)
  trail.visit("#first")
  expect(trail.target(1)).toBe("#second")
  trail.visit("#third")
  expect(trail.target(1)).toBeUndefined()
  setKey("two")
  expect(trail.target(-1)).toBeUndefined()
})
