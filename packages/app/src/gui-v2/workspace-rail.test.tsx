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

function mountRail(initial = false) {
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
          places={{ code: "#code", chat: "#chat" }}
          items={[]}
        />
      ),
      document.body,
    ),
  )
  return states
}

test("the browser entry is available in both rail states", () => {
  mountRail(false)
  expect(document.querySelector('[data-action="rail-browser"]')).not.toBeNull()
  cleanups.pop()?.()
  document.body.replaceChildren()
  mountRail(true)
  expect(document.querySelector('[data-action="rail-browser"]')).not.toBeNull()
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

test("a collapsed rail opens the browser without touching the sidebar state", async () => {
  const states = mountRail(false)
  const opened = new Promise<void>((resolve) =>
    window.addEventListener("gui-v2:open-browser", () => resolve(), { once: true }),
  )
  document.querySelector<HTMLButtonElement>('[data-action="rail-browser"]')!.click()
  await opened
  expect(states).toEqual([])
})

test("the settings entry stays in the rail foot when collapsed", () => {
  mountRail(false)
  expect(document.querySelector('[data-action="open-settings"]')).not.toBeNull()
  expect(document.querySelector(".gui-v2-scheme-strip")).toBeNull()
})
