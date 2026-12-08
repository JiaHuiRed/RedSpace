import { afterEach, beforeEach, expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import { WorkspaceRail } from "./workspace-rail"

// Focused headless checks for the rail entries added for the settings/browser
// work order. The browser call surfaces as the same-window
// `gui-v2:open-browser` event that the right pane owns.
const cleanups: Array<() => void> = []
let narrow = false
const originalMatchMedia = window.matchMedia

beforeEach(() => {
  narrow = false
  localStorage.clear()
  window.matchMedia = ((query: string) => ({
    matches: query.includes("820px") && narrow,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
})

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
  window.matchMedia = originalMatchMedia
  localStorage.clear()
})

function mountRail(initial = false, titles: string[] = []) {
  const [expanded, setExpanded] = createSignal(initial)
  const states: boolean[] = []
  cleanups.push(
    render(
      () => (
        <WorkspaceRail
          expanded={expanded()}
          setExpanded={(value) => {
            states.push(value)
            setExpanded(value)
          }}
          mode="code"
          onToggleProject={() => {}}
          serverKey="test-server"
          places={{ code: "#code", chat: "#chat" }}
          items={titles.map((title) => ({ id: title, title, directory: "/" + title, detail: title }))}
        />
      ),
      document.body,
    ),
  )
  return states
}

test("both rail layouts offer one set of tools, with shortcuts above settings when collapsed", () => {
  mountRail(false)
  const rail = document.querySelector("#gui-v2-rail")!
  expect([...rail.querySelectorAll("button, a")].map((el) => el.getAttribute("data-action") ?? el.getAttribute("data-mode")))
    .toEqual(["toggle-sidebar", "code", "chat", "rail-project", "rail-new", "rail-terminal", "rail-browser", "rail-music", "rail-flight", "rail-background", "open-settings"])
  expect(rail.querySelector(".gui-v2-rail-quick-tools")?.getAttribute("aria-label")).toBeTruthy()
  rail.querySelector<HTMLButtonElement>('[data-action="toggle-sidebar"]')!.click()
  expect([...rail.querySelectorAll(".gui-v2-rail-tools button")].map((button) => button.getAttribute("data-action")))
    .toEqual(["rail-terminal", "rail-browser", "rail-music", "rail-flight", "rail-background"])
  expect(rail.querySelector(".gui-v2-rail-quick-tools")).toBeNull()
  expect(rail.querySelector('nav [data-action="rail-recent"]')).toBeNull()
  expect(rail.querySelector('[data-action="rail-providers"], [data-action="rail-scheme"]')).toBeNull()
})

test("opening music from the collapsed narrow rail does not trigger close or move focus", () => {
  narrow = true
  const states = mountRail()
  const music = document.querySelector<HTMLButtonElement>('[data-action="rail-music"]')!
  let calls = 0
  window.addEventListener("gui-v2:toggle-music", () => calls++, { once: true })
  music.focus()
  music.click()
  expect(calls).toBe(1)
  expect(states).toEqual([])
  expect(document.activeElement).toBe(music)
})

test("a narrow expanded rail closes before opening the browser pane", async () => {
  narrow = true
  const states = mountRail(true)
  const opened = new Promise<void>((resolve) =>
    window.addEventListener("gui-v2:open-browser", () => resolve(), { once: true }),
  )
  document.querySelector<HTMLButtonElement>('[data-action="rail-browser"]')!.click()
  await opened
  expect(states).toEqual([false])
})

test("the settings entry stays in the rail foot when collapsed", () => {
  mountRail(false)
  expect(document.querySelector('[data-action="open-settings"]')).not.toBeNull()
  expect(document.querySelector(".gui-v2-scheme-strip")).toBeNull()
})

test("the project directory shows five recent entries until expanded", () => {
  const titles = ["redspace", "redmon", "redclaw", "redball", "typered", "studio", "older"]
  mountRail(true, titles)
  const visible = () => [...document.querySelectorAll<HTMLElement>("[data-rail-owner]")].map((el) => el.dataset.railOwner)
  const more = document.querySelector<HTMLButtonElement>(".gui-v2-rail-projects-more")!
  expect(visible()).toEqual(titles.slice(0, 5))
  more.click()
  expect(visible()).toEqual(titles)
  more.click()
  expect(visible()).toEqual(titles.slice(0, 5))
})
