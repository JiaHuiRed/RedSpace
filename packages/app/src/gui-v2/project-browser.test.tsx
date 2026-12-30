import { afterEach, expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import type { BrowserCommand, BrowserUpdate, ProjectBrowser } from "@redcode-ai/core/project-browser"
import { createProjectBrowser, ProjectBrowserPane } from "./project-browser"
import { projectServices, terminalServices, watchTerminal } from "./project-services"
import { t } from "./strings"

test("development output yields local suggestions, never credentials or external links", () => {
  expect(
    projectServices(
      "\x1b[33mLocal:\x1b[0m http://localhost:5173/form?key=secret#abc\nhttp://0.0.0.0:3000, http://[::1]:8080/",
    ),
  ).toEqual(["http://localhost:5173/form", "http://127.0.0.1:3000/", "http://[::1]:8080/"])
  expect(
    projectServices(
      "http://localhost:8000@evil.net http://localhost.attacker.org:8000/ https://example.org/ http://localhost:123456/",
    ),
  ).toEqual([])
})
test("terminal output is scoped, bounded and forgotten on disposal", () => {
  const client = {}
  const a = watchTerminal(client, "/project")
  const b = watchTerminal(client, "/project")
  a.read("Local: http://local")
  a.read("host:51")
  a.read("73/path")
  a.read("/index\r\n")
  expect(terminalServices(client, "/project")).toEqual(["http://localhost:5173/path/index"])
  a.read("http://localhost:4000")
  a.read("@external.invalid\n")
  expect(terminalServices(client, "/project")).toEqual(["http://localhost:5173/path/index"])
  b.read("http://localhost:4000")
  expect(terminalServices(client, "/project")).toHaveLength(2)
  expect(terminalServices(client, "/other")).toEqual([])
  expect(terminalServices({}, "/project")).toEqual([])
  a.dispose()
  expect(terminalServices(client, "/project")).toEqual(["http://localhost:4000/"])
  b.dispose()
  expect(terminalServices(client, "/project")).toEqual([])
})

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.replaceChildren()
})
test("native preview never follows log text automatically and ignores old session events", async () => {
  const requests: BrowserCommand[] = []
  const notes: string[] = []
  const [id, setId] = createSignal("ses_first")
  let receive!: (update: BrowserUpdate) => void
  let binding = ""
  let reveal = 0
  const bridge: ProjectBrowser = {
    async send(token, command) {
      binding = token
      requests.push(command)
      if (command.action === "capture")
        return { jpeg: btoa("preview"), revision: 1, width: 720, height: 420, location: "http://localhost:3000/" }
    },
    listen(fn) {
      receive = fn
      return () => {}
    },
  }
  dispose = render(() => {
    const controller = createProjectBrowser(
      () => bridge,
      () => ({ directory: "/p", sessionID: id() }),
      () => reveal++,
      (text) => !!notes.push(text),
    )
    return (
      <ProjectBrowserPane
        controller={controller}
        addresses={["http://localhost:3000/"]}
        obscured={false}
        html={() => {}}
        close={() => {}}
        add={() => true}
      />
    )
  }, document.body)
  const click = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!.click()
  expect(requests.map((c) => c.action)).toEqual(["bind"])
  click("[data-action=open-project-service]")
  expect(requests.at(-1)).toEqual({ action: "navigate", url: "http://localhost:3000/" })
  const state = {
    url: "http://localhost:3000/",
    shared: false,
    busy: false,
    title: "",
    detached: false,
    back: false,
    forward: false,
    loading: false,
  }
  receive({ binding, state, reveal: true, note: "selector" })
  expect(document.querySelector("[data-slot=project-page]")).toBeTruthy()
  click("[data-action=project-share]")
  expect(requests.at(-1)).toEqual({ action: "share", enabled: true })
  receive({ binding, state: { ...state, shared: true, busy: true, back: true } })
  expect(document.querySelector<HTMLButtonElement>(".project-page-bar button")?.disabled).toBe(false)
  click("[data-action=project-share]")
  expect(requests.at(-1)).toEqual({ action: "share", enabled: false })
  Array.from(document.querySelectorAll("button"))
    .find((el) => el.textContent === t("visual.annotate"))!
    .click()
  await new Promise((resolve) => setTimeout(resolve, 5))
  expect(document.querySelector("[data-component=visual-selection]")).toBeTruthy()
  expect(document.querySelector("[data-slot=project-page]")).toBeNull()
  const stale = binding
  setId("ses_next")
  receive({ binding: stale, state, reveal: true, note: "stale" })
  expect(notes).toEqual(["selector"])
  expect(reveal).toBe(1)
  expect(document.querySelector("[data-component=visual-selection]")).toBeNull()
})
