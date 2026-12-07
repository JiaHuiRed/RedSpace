import { afterEach, expect, test } from "bun:test"
import type { Session } from "@redcode-ai/sdk/v2/client"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import { ActivityIsland, type IslandSessions } from "./workbench-activity-island"
import type { Collection } from "./workbench-home-data"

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
