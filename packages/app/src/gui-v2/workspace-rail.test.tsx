import { afterEach, beforeEach, expect, test } from "bun:test"
import { createSignal, type ComponentProps } from "solid-js"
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
  sessionStorage.clear()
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
  sessionStorage.clear()
})

const entry = (title: string) => ({ id: title, title, directory: "/" + title, detail: title })

function mountRail(initial = false, options: Partial<ComponentProps<typeof WorkspaceRail>> = {}) {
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
          home={true}
          companions={[]}
          onManageCompanions={() => {}}
          projects={[]}
          {...options}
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
  const tools = ["rail-terminal", "rail-browser", "rail-music", "rail-flight", "rail-background"]
  expect([...rail.querySelectorAll("button, a")].map((el) => el.getAttribute("data-action") ?? el.getAttribute("data-mode")))
    .toEqual(["toggle-sidebar", "rail-home", "rail-recent", "rail-project", "rail-manage-companions", "rail-workspaces", ...tools, "open-settings"])
  expect(rail.querySelector(".gui-v2-rail-quick-tools")?.getAttribute("aria-label")).toBeTruthy()
  expect(rail.querySelector('.gui-v2-rail-foot [data-action="open-settings"]')).not.toBeNull()
  expect(rail.querySelector(".gui-v2-scheme-strip")).toBeNull()
  rail.querySelector<HTMLButtonElement>('[data-action="toggle-sidebar"]')!.click()
  expect([...rail.querySelectorAll(".gui-v2-rail-tools button")].map((button) => button.getAttribute("data-action")))
    .toEqual(tools)
  expect(rail.querySelector(".gui-v2-rail-quick-tools")).toBeNull()
  const group = rail.querySelector<HTMLDetailsElement>("details.gui-v2-rail-tools")!
  expect(group.open).toBe(true)
  group.open = false
  group.dispatchEvent(new Event("toggle"))
  const toggle = rail.querySelector<HTMLButtonElement>('[data-action="toggle-sidebar"]')!
  toggle.click()
  toggle.click()
  expect(rail.querySelector<HTMLDetailsElement>("details.gui-v2-rail-tools")!.open).toBe(false)
  expect(rail.querySelector('nav [data-action="rail-recent"]')).not.toBeNull()
  expect(rail.querySelector('nav [data-mode]')).toBeNull()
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

test("the project directory shows five recent entries until expanded", () => {
  const titles = ["redspace", "redmon", "redclaw", "redball", "typered", "studio", "older"]
  mountRail(true, { projects: ["global", ...titles].map(entry) })
  const visible = () => [...document.querySelectorAll<HTMLElement>("[data-rail-owner]")].map((el) => el.dataset.railOwner)
  const more = document.querySelector<HTMLButtonElement>(".gui-v2-rail-projects-more")!
  expect(visible()).toEqual(titles.slice(0, 5))
  more.click()
  expect(visible()).toEqual(titles)
  more.click()
  expect(visible()).toEqual(titles.slice(0, 5))
})

test("daily, project home and readers share the same companion and project links", () => {
  const companion = entry("comp_nav")
  const project = { ...entry("comp_nav"), title: "Project", directory: "/long/path/to/project" }
  const [mode, setMode] = createSignal<"chat" | "code">("chat")
  const [home, setHome] = createSignal(true)
  mountRail(true, {
    get mode() { return mode() },
    get home() { return home() },
    get owner() { return mode() === "chat" ? companion : project },
    companions: [companion],
    projects: [project],
  })
  const links = [...document.querySelectorAll("[data-rail-owner]")]
  expect(links.map((link) => link.getAttribute("href"))).toEqual(["#home/comp_nav", "#code/comp_nav"])
  expect(links[0].querySelector(".gui-v2-companion-avatar")).not.toBeNull()
  expect(links[1].textContent).toBe("Project")
  expect(links.map((link) => link.hasAttribute("aria-current"))).toEqual([true, false])
  expect(document.querySelector('[data-action="rail-recent"]')?.getAttribute("href")).toBe("#chat/comp_nav")
  setHome(false)
  expect(document.querySelector("#gui-v2-rail-history")).not.toBeNull()
  setMode("code")
  setHome(true)
  expect(links.map((link) => link.hasAttribute("aria-current"))).toEqual([false, true])
  expect(document.querySelector('[data-action="rail-home"]')?.getAttribute("aria-current")).toBe("page")
  expect(document.querySelector("#gui-v2-rail-history")).toBeNull()
  document.querySelector<HTMLButtonElement>('[data-action="rail-recent"]')!.click()
  expect(document.querySelector("#gui-v2-rail-history")).not.toBeNull()
  setHome(false)
  expect(links.every((link) => link.isConnected)).toBe(true)
  const hash = location.hash
  try {
    document.querySelector<HTMLButtonElement>('[data-action="rail-new"]')!.click()
    expect(location.hash).toBe("#code/comp_nav")
  } finally {
    location.hash = hash
  }
})

test("management and workspaces remain reachable without companions and Escape respects a dialog", () => {
  let managed = 0
  const states = mountRail(false, { onManageCompanions: () => managed++, projects: [entry("studio")] })
  const manage = () => document.querySelector<HTMLButtonElement>('[data-action="rail-manage-companions"]')!.click()
  manage()
  document.querySelector<HTMLButtonElement>('[data-action="rail-workspaces"]')!.click()
  expect(document.querySelector('[href="#code/studio"]')).not.toBeNull()
  manage()
  expect(managed).toBe(2)
  const dialog = document.createElement("dialog")
  dialog.open = true
  document.body.append(dialog)
  const escape = () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
  escape()
  expect(states).toEqual([true])
  dialog.remove()
  escape()
  expect(states).toEqual([true, false])
})
