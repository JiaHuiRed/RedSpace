import { afterEach, expect, test } from "bun:test"
import type { FileNode, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { render } from "solid-js/web"
import {
  childDirectory,
  isAbsoluteServerPath,
  isServerRoot,
  parentDirectory,
  ServerDirectoryPicker,
} from "./server-directory-picker"

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
})

async function waitFor(check: () => boolean, label: string) {
  const limit = Date.now() + 2000
  while (!check()) {
    if (Date.now() >= limit) throw Error(`Expected ${label} did not arrive`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

type Tree = Record<string, { directories: string[]; files?: string[] }>
type PathInfo = { home: string; state: string; config: string; worktree: string; directory: string }
type Calls = { paths: (string | undefined)[]; lists: string[] }

const tree: Tree = {
  "/": { directories: ["home", "srv"] },
  "/home": { directories: ["kit"] },
  "/home/kit": { directories: ["projects", "music"], files: ["notes.txt"] },
  "/home/kit/projects": { directories: ["redcode"] },
  "/srv": { directories: ["app"] },
  "/srv/app": { directories: [] },
}

const windowsTree: Tree = {
  "C:\\Users": { directories: ["ME"] },
  "C:\\Users\\me": { directories: ["Projects"] },
  "C:\\Users\\me\\Projects": { directories: [] },
  "\\\\server\\share": { directories: ["docs"] },
  "\\\\server\\share\\docs": { directories: [] },
}

function node(directory: string, name: string, type: "file" | "directory"): FileNode {
  return { name, path: name, absolute: childDirectory(directory, name), type, ignored: false }
}

function entriesFrom(source: Tree, directory: string): FileNode[] {
  const dir = source[directory]
  if (!dir) return []
  return [
    ...dir.directories.map((name) => node(directory, name, "directory")),
    ...(dir.files ?? []).map((name) => node(directory, name, "file")),
  ]
}

function pathInfo(directory: string, home: string): PathInfo {
  return { home, state: "/state", config: "/config", worktree: directory, directory }
}

function makeClient(
  path: (params: { directory?: string } | undefined, signal: AbortSignal) => Promise<{ data: PathInfo }>,
  list: (params: { directory: string; path: string }, signal: AbortSignal) => Promise<{ data: FileNode[] }>,
) {
  return {
    path: {
      get: (params: { directory?: string } | undefined, options: { signal: AbortSignal }) => path(params, options.signal),
    },
    file: {
      list: (params: { directory: string; path: string }, options: { signal: AbortSignal }) =>
        list(params, options.signal),
    },
  } as unknown as OpencodeClient
}

function server(init: {
  home: string
  tree?: Tree
  resolve?: (raw: string) => string
  fail?: (directory: string) => Error | undefined
}) {
  const calls: Calls = { paths: [], lists: [] }
  const source = init.tree ?? tree
  const client = makeClient(
    (params) => {
      const raw = params?.directory
      calls.paths.push(raw)
      const directory = raw === undefined ? init.home : (init.resolve?.(raw) ?? raw)
      return Promise.resolve({ data: pathInfo(directory, init.home) })
    },
    (params) => {
      calls.lists.push(params.directory)
      const error = init.fail?.(params.directory)
      if (error) return Promise.reject(error)
      return Promise.resolve({ data: entriesFrom(source, params.directory) })
    },
  )
  return { client, calls }
}

function mount(client: OpencodeClient) {
  const result = { selects: [] as string[], cancels: 0, unauthorized: 0 }
  const dispose = render(
    () => (
      <ServerDirectoryPicker
        client={client}
        onSelect={(directory) => result.selects.push(directory)}
        onCancel={() => result.cancels++}
        onUnauthorized={() => result.unauthorized++}
      />
    ),
    document.body,
  )
  cleanups.push(dispose)
  return result
}

const picker = () => document.querySelector<HTMLDialogElement>('[data-component="server-directory-picker"]')
const status = () => picker()?.getAttribute("data-status")
const current = () => document.querySelector('[data-slot="directory-current"]')?.textContent
const rows = () =>
  [...document.querySelectorAll<HTMLButtonElement>("[data-directory]")].map((button) =>
    button.getAttribute("data-directory"),
  )
const row = (directory: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("[data-directory]")].find(
    (button) => button.getAttribute("data-directory") === directory,
  ) ?? null

function action<T extends HTMLElement = HTMLElement>(name: string) {
  return document.querySelector<T>(`[data-action="${name}"]`)!
}

function submitPath(value: string) {
  const input = action<HTMLInputElement>("directory-path")
  input.value = value
  input.dispatchEvent(new Event("input", { bubbles: true }))
  document
    .querySelector<HTMLFormElement>("form.gui-v2-directory-form")!
    .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
}

test("server path helpers cover POSIX, drive and UNC forms", () => {
  expect(isAbsoluteServerPath("/")).toBe(true)
  expect(isAbsoluteServerPath("/home/kit")).toBe(true)
  expect(isAbsoluteServerPath("C:\\Users\\me")).toBe(true)
  expect(isAbsoluteServerPath("C:/Users/me")).toBe(true)
  expect(isAbsoluteServerPath("\\\\server\\share\\docs")).toBe(true)
  expect(isAbsoluteServerPath("C:")).toBe(false)
  expect(isAbsoluteServerPath("relative/path")).toBe(false)
  expect(isAbsoluteServerPath("   ")).toBe(false)

  expect(childDirectory("/", "home")).toBe("/home")
  expect(childDirectory("/home/", "kit")).toBe("/home/kit")
  expect(childDirectory("C:\\", "Users")).toBe("C:\\Users")
  expect(childDirectory("C:/", "Users")).toBe("C:/Users")
  expect(childDirectory("C:\\Users", "me")).toBe("C:\\Users\\me")
  expect(childDirectory("\\\\server\\share", "docs")).toBe("\\\\server\\share\\docs")

  expect(parentDirectory("/home/kit")).toBe("/home")
  expect(parentDirectory("/home")).toBe("/")
  expect(parentDirectory("/")).toBeUndefined()
  expect(parentDirectory("C:\\Users\\me")).toBe("C:\\Users")
  expect(parentDirectory("C:\\Users")).toBe("C:\\")
  expect(parentDirectory("C:\\")).toBeUndefined()
  expect(parentDirectory("C:/Users")).toBe("C:/")
  expect(parentDirectory("\\\\server\\share\\docs")).toBe("\\\\server\\share")
  expect(parentDirectory("\\\\server\\share")).toBeUndefined()

  expect(isServerRoot("/")).toBe(true)
  expect(isServerRoot("C:\\")).toBe(true)
  expect(isServerRoot("C:/")).toBe(true)
  expect(isServerRoot("\\\\server\\share")).toBe(true)
  expect(isServerRoot("/home")).toBe(false)
  expect(isServerRoot("C:\\Users")).toBe(false)
})

test("mounting opens a modal dialog on the server home and lists only directories", async () => {
  const { client, calls } = server({ home: "/home/kit" })
  mount(client)
  await waitFor(() => !!row("/home/kit/projects"), "home listing")
  const dialog = picker()
  expect(dialog?.open).toBe(true)
  expect(calls.paths).toEqual([undefined])
  expect(calls.lists).toEqual(["/home/kit"])
  expect(rows().sort()).toEqual(["/home/kit/music", "/home/kit/projects"])
  expect(current()).toBe("/home/kit")
  expect(action<HTMLButtonElement>("select-directory").disabled).toBe(false)
})

test("entering a subdirectory, going up, reaching the root and returning home", async () => {
  const { client, calls } = server({ home: "/home/kit" })
  mount(client)
  await waitFor(() => !!row("/home/kit/projects"), "home listing")

  row("/home/kit/projects")!.click()
  await waitFor(() => !!row("/home/kit/projects/redcode"), "projects listing")
  expect(calls.lists).toEqual(["/home/kit", "/home/kit/projects"])
  expect(calls.paths).toEqual([undefined])

  action("directory-up").click()
  await waitFor(() => !!row("/home/kit/projects"), "back to home")
  action("directory-up").click()
  await waitFor(() => current() === "/home" && !!row("/home/kit"), "/home")
  action("directory-up").click()
  await waitFor(() => current() === "/", "filesystem root")
  expect(rows().sort()).toEqual(["/home", "/srv"])
  expect(action<HTMLButtonElement>("select-directory").disabled).toBe(true)
  expect(document.querySelector('[data-slot="directory-root-hint"]')?.textContent).not.toBe("")
  expect(action<HTMLButtonElement>("directory-up").disabled).toBe(true)

  action("directory-home").click()
  await waitFor(() => current() === "/home/kit" && !!row("/home/kit/projects"), "home shortcut")
})

test("a pasted absolute path is verified through its parent before selection", async () => {
  const { client, calls } = server({ home: "/home/kit" })
  const view = mount(client)
  await waitFor(() => !!row("/home/kit/projects"), "home listing")

  submitPath("/srv/app")
  await waitFor(() => status() === "ready" && current() === "/srv/app", "typed listing")
  expect(calls.paths).toEqual([undefined, "/srv/app"])
  expect(calls.lists).toEqual(["/home/kit", "/srv", "/srv/app"])
  expect(action<HTMLInputElement>("directory-path").value).toBe("/srv/app")
  expect(action<HTMLButtonElement>("select-directory").disabled).toBe(false)

  action("select-directory").click()
  expect(view.selects).toEqual(["/srv/app"])
})

test("a missing directory or a file path is rejected instead of becoming an empty folder", async () => {
  const { client, calls } = server({ home: "/home/kit" })
  const view = mount(client)
  await waitFor(() => !!row("/home/kit/projects"), "home listing")

  submitPath("/srv/missing")
  await waitFor(() => !!action("directory-retry"), "missing error")
  expect(calls.lists).toEqual(["/home/kit", "/srv"])
  expect(calls.lists).not.toContain("/srv/missing")
  expect(action<HTMLButtonElement>("select-directory").disabled).toBe(true)

  submitPath("/home/kit/notes.txt")
  await waitFor(() => calls.lists.at(-1) === "/home/kit" && !!action("directory-retry"), "file rejected")
  expect(calls.lists).not.toContain("/home/kit/notes.txt")
  expect(action<HTMLButtonElement>("select-directory").disabled).toBe(true)
  expect(view.selects).toEqual([])
})

test("relative input is rejected locally without sending a request", async () => {
  const { client, calls } = server({ home: "/home/kit" })
  mount(client)
  await waitFor(() => !!row("/home/kit/projects"), "home listing")

  submitPath("srv/app")
  await waitFor(() => !!document.querySelector(".gui-v2-directory-alert"), "validation message")
  expect(calls.paths).toEqual([undefined])
  expect(calls.lists).toEqual(["/home/kit"])
})

test("Windows drive and UNC paths keep separators and match parent entries case-insensitively", async () => {
  const { client, calls } = server({
    home: "C:\\Users\\me",
    tree: windowsTree,
    resolve: (raw) => (raw.toLowerCase() === "c:/users/me" ? "C:\\Users\\me" : raw),
  })
  const view = mount(client)
  await waitFor(() => !!row("C:\\Users\\me\\Projects"), "windows home listing")

  submitPath("c:/users/me")
  await waitFor(() => status() === "ready" && current() === "C:\\Users\\me", "windows typed listing")
  expect(calls.paths).toEqual([undefined, "c:/users/me"])
  expect(calls.lists).toEqual(["C:\\Users\\me", "C:\\Users", "C:\\Users\\me"])

  submitPath("\\\\server\\share\\docs")
  await waitFor(() => status() === "ready" && current() === "\\\\server\\share\\docs", "unc listing")
  expect(calls.lists.at(-2)).toBe("\\\\server\\share")
  expect(calls.lists.at(-1)).toBe("\\\\server\\share\\docs")
  expect(action<HTMLButtonElement>("select-directory").disabled).toBe(false)

  action("select-directory").click()
  expect(view.selects).toEqual(["\\\\server\\share\\docs"])
})

test("Cancel and the native cancel event both report cancellation", async () => {
  const { client } = server({ home: "/home/kit" })
  const view = mount(client)
  await waitFor(() => !!row("/home/kit/projects"), "home listing")

  action("cancel-directory").click()
  expect(view.cancels).toBe(1)
  expect(picker()?.open).toBe(false)

  picker()!.dispatchEvent(new Event("cancel", { cancelable: true }))
  expect(view.cancels).toBe(2)
})

test("a failed listing shows retry, and a 401 reports unauthorized", async () => {
  let attempts = 0
  const failing = server({
    home: "/home/kit",
    fail: (directory) => {
      if (directory !== "/home/kit") return undefined
      attempts++
      return attempts === 1 ? new Error("listing failed", { cause: { status: 500 } }) : undefined
    },
  })
  mount(failing.client)
  await waitFor(() => !!action("directory-retry"), "listing error")
  expect(action<HTMLButtonElement>("select-directory").disabled).toBe(true)
  action("directory-retry").click()
  await waitFor(() => !!row("/home/kit/projects"), "retry listing")
  expect(failing.calls.lists.filter((directory) => directory === "/home/kit").length).toBe(2)

  const unauthorized = server({
    home: "/home/kit",
    fail: (directory) =>
      directory === "/home/kit" ? new Error("unauthorized", { cause: { status: 401 } }) : undefined,
  })
  const view = mount(unauthorized.client)
  await waitFor(() => view.unauthorized === 1, "unauthorized callback")
  expect(view.cancels).toBe(0)
  expect(document.querySelector('[data-action="directory-retry"]')).toBeNull()
})

test("a late listing from an aborted request cannot replace the current folder", async () => {
  let resolveHome!: (value: { data: FileNode[] }) => void
  const pendingHome = new Promise<{ data: FileNode[] }>((resolve) => (resolveHome = resolve))
  let homeSignal: AbortSignal | undefined
  const client = makeClient(
    (params) => Promise.resolve({ data: pathInfo(params?.directory ?? "/home/kit", "/home/kit") }),
    (params, signal) => {
      if (params.directory === "/home/kit") {
        homeSignal = signal
        return pendingHome
      }
      return Promise.resolve({ data: entriesFrom(tree, params.directory) })
    },
  )
  mount(client)
  await waitFor(() => !!homeSignal, "home request")

  submitPath("/srv/app")
  await waitFor(() => status() === "ready" && current() === "/srv/app", "typed listing")
  expect(homeSignal?.aborted).toBe(true)

  resolveHome({ data: entriesFrom(tree, "/home/kit") })
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(current()).toBe("/srv/app")
  expect(row("/home/kit/projects")).toBeNull()
})
