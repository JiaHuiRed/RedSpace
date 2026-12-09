import { afterEach, expect, test } from "bun:test"
import { createOpencodeClient } from "@redcode-ai/sdk/v2/client"
import { render } from "solid-js/web"
import { GuiV2Shell } from "./index"
import { workspaceLocation } from "./workspace-sessions"
import { SessionAgentPicker, SessionModelPicker, type ModelSelection } from "./session-model"

const directory = "D:\\example\\选中的项目"
const cleanups: Array<() => void> = []

function clientFor(handle: (r: Request) => Response | Promise<Response>) {
  return createOpencodeClient({
    baseUrl: "http://gui-v2.test",
    fetch: Object.assign(async (input: RequestInfo | URL) => handle(new Request(input)), { preconnect() {} }),
  })
}

async function waitFor(check: () => boolean) {
  const limit = Date.now() + 1500
  while (!check()) {
    if (Date.now() >= limit) throw Error("Expected UI state did not arrive")
    await Bun.sleep(5)
  }
}

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
  history.replaceState(null, "", "#code")
})

test("cancelling the folder picker does not resolve; a confirmed folder opens its project draft", async () => {
  history.replaceState(null, "", "#code")
  const reads: Array<string | null> = []
  const project = { id: "proj_chosen", worktree: directory, sandboxes: [], time: { created: 1, updated: 1 } }
  const client = clientFor((r) => {
    const url = new URL(r.url)
    if (r.method === "GET" && url.pathname === "/project/current") {
      reads.push(url.searchParams.get("directory"))
      return Response.json(project)
    }
    if (r.method === "GET" && url.pathname === "/project") return Response.json([project])
    if (r.method === "POST" && url.pathname === "/session") throw Error("Picking a folder must not create a session")
    return Response.json([])
  })
  let picked: string | undefined
  let pickerCalls = 0
  cleanups.push(
    render(
      () => (
        <GuiV2Shell
          connect={async () => client}
          serverKey="test"
          chooseDirectory={async () => {
            pickerCalls++
            return picked
          }}
        />
      ),
      document.body,
    ),
  )
  const picker = () => document.querySelector<HTMLButtonElement>('[data-action="new-folder-session"]')
  // 已有可写项目时，首页把「打开文件夹」收在项目选择器里：先展开再选。
  await waitFor(() => !!document.querySelector("[data-home-project]"))
  document.querySelector<HTMLButtonElement>("[data-home-project]")!.click()
  await waitFor(() => !!picker())
  picker()!.click()
  await waitFor(() => !picker()!.disabled)
  expect(reads).toEqual([])
  expect(pickerCalls).toBe(1)
  picked = directory
  picker()!.click()
  picker()!.click()
  await waitFor(() => location.hash === "#code/proj_chosen/new")
  await waitFor(() => !!document.querySelector('textarea[data-slot="draft"]'))
  expect(reads).toEqual([directory])
  expect(pickerCalls).toBe(2)
})

test("leaving Code before the native folder chooser returns cannot open a draft", async () => {
  history.replaceState(null, "", "#code")
  const choice = Promise.withResolvers<string>()
  let reads = 0
  const client = clientFor((r) => {
    if (new URL(r.url).pathname === "/project/current") reads++
    return Response.json([])
  })
  cleanups.push(
    render(
      () => (
        <GuiV2Shell
          connect={async () => client}
          serverKey="test"
          chooseDirectory={() => choice.promise}
        />
      ),
      document.body,
    ),
  )
  const action = '[data-action="new-folder-session"]'
  await waitFor(() => !!document.querySelector(action))
  document.querySelector<HTMLButtonElement>(action)!.click()
  location.hash = "chat"
  window.dispatchEvent(new HashChangeEvent("hashchange"))
  await waitFor(() => !document.querySelector(action))
  choice.resolve(directory)
  await Bun.sleep(0)
  expect(reads).toBe(0)
  expect(location.hash).toBe("#chat")
})

test("a non-Git folder draft keeps its exact directory across a refresh and sends it", async () => {
  history.replaceState(null, "", "#code")
  const global = { id: "global", worktree: "/", name: "global", sandboxes: [], time: { created: 1, updated: 1 } }
  const created = {
    id: "ses_loose",
    slug: "loose",
    projectID: "global",
    mode: "code",
    directory,
    time: { created: 2, updated: 2 },
  }
  const creates: Array<string | null> = []
  let sent: { messageID?: string; parts?: Array<Record<string, unknown>> } = {}
  const client = clientFor(async (r) => {
    const url = new URL(r.url)
    if (r.method === "GET" && url.pathname === "/project/current") return Response.json(global)
    if (r.method === "GET" && url.pathname === "/project") return Response.json([global])
    if (r.method === "GET" && url.pathname === "/session") return Response.json([])
    if (r.method === "POST" && url.pathname === "/session") {
      creates.push(url.searchParams.get("directory"))
      return Response.json(created)
    }
    if (r.method === "POST" && url.pathname === `/session/${created.id}/prompt_async`) {
      sent = await r.json()
      return new Response(null, { status: 204 })
    }
    if (r.method === "GET" && url.pathname === `/session/${created.id}/message/${sent.messageID}`) {
      return Response.json({
        info: { id: sent.messageID, role: "user", sessionID: created.id },
        parts: (sent.parts ?? []).map((part) => ({ ...part, sessionID: created.id, messageID: sent.messageID })),
      })
    }
    return Response.json([])
  })
  const mount = () =>
    render(
      () => (
        <GuiV2Shell
          connect={async () => client}
          serverKey="test"
          chooseDirectory={async () => directory}
        />
      ),
      document.body,
    )
  cleanups.push(mount())
  const picker = () => document.querySelector<HTMLButtonElement>('[data-action="new-folder-session"]')
  await waitFor(() => !!picker())
  picker()!.click()
  // workspaceHref 会 URI 编码 `new:<opaque>`；用解析后的 sessionID 判断，别只看原始字符串。
  await waitFor(() => workspaceLocation(location.hash).sessionID?.startsWith("new:") === true)
  // The opaque handle must not be mistaken for `/new` at the end of the route.
  const draftHash = location.hash
  expect(workspaceLocation(draftHash)).toMatchObject({ mode: "code", ownerID: "global" })
  expect(draftHash.endsWith("/new")).toBe(false)
  expect(draftHash).not.toContain("选中的项目")
  expect(creates).toHaveLength(0)

  // Simulate a refresh: the hash and local draft bucket survive, so the exact
  // selected directory is still delivered when the first message creates it.
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
  cleanups.push(mount())
  await waitFor(() => !!document.querySelector('textarea[data-slot="draft"]'))
  expect(location.hash).toBe(draftHash)
  const editor = document.querySelector<HTMLTextAreaElement>('textarea[data-slot="draft"]')!
  editor.value = "loose draft"
  editor.dispatchEvent(new InputEvent("input", { bubbles: true }))
  const send = document.querySelector<HTMLButtonElement>('[data-action="send-message"]')!
  await waitFor(() => !send.disabled)
  send.click()
  await waitFor(() => creates.length === 1)
  expect(creates[0]).toBe(directory)
  // 等首发完整落定（创建→prompt→读回确认→路由）再卸载，别把未完成的请求留给下一组。
  await waitFor(() => location.hash === "#code/global/ses_loose")
  await waitFor(() => !!document.querySelector('[data-action="back-to-session-list"]'))
})

test("model selection loads on demand for this directory and preserves provider identity", async () => {
  const requests: URL[] = []
  const client = clientFor((r) => {
    requests.push(new URL(r.url))
    return Response.json({
      providers: ["first", "second"].map((id) => ({
        id,
        name: id,
        models: { shared: { id: "same/name", name: "Same name" } },
      })),
    })
  })
  const choices: Array<ModelSelection | undefined> = []
  const inherited = { providerID: "first", modelID: "same/name" }
  cleanups.push(
    render(
      () => (
        <SessionModelPicker
          client={client}
          directory={directory}
          initialModel={inherited}
          onSelect={(m) => choices.push(m)}
        />
      ),
      document.body,
    ),
  )
  const details = document.querySelector("details")!
  expect(requests).toHaveLength(0)
  const open = () => {
    details.open = true
    details.dispatchEvent(new Event("toggle"))
  }
  const openProvider = (providerID: string) => {
    details.querySelector<HTMLButtonElement>(".mep-provider-row")!.click()
    const row = details.querySelector<HTMLButtonElement>(`.mep-fly-row[data-provider-id="${providerID}"]`)
    row!.click()
  }
  const chooseModel = (providerID: string, modelID: string) => {
    openProvider(providerID)
    details.querySelector<HTMLButtonElement>(`[data-model-id="${modelID}"]`)!.click()
  }
  open()
  await waitFor(() => !!details.querySelector('[data-component="model-effort-picker"]'))
  expect(
    requests
      .filter((u) => u.pathname === "/config/providers")
      .map((u) => [u.pathname, u.searchParams.get("directory")]),
  ).toEqual([["/config/providers", directory]])
  expect(choices).toBeEmpty()
  chooseModel("second", "same/name")
  expect(choices).toEqual([{ providerID: "second", modelID: "same/name" }])
  expect(inherited.providerID).toBe("first")
  open()
  await waitFor(() => !!details.querySelector('[data-action="default-model"]'))
  details.querySelector<HTMLButtonElement>('[data-action="default-model"]')!.click()
  expect(choices).toEqual([{ providerID: "second", modelID: "same/name" }, undefined])
  // 额度直读只拉一次：再次打开复用同一份快照。
  expect(requests.filter((u) => u.pathname === "/provider/quota")).toHaveLength(1)
})

test("inherited effort survives opening the picker; only an explicit effort change updates it", async () => {
  const client = clientFor(() =>
    Response.json({
      providers: [{ id: "p", name: "p", models: { a: { id: "a", variants: { low: {}, high: {} } } } }],
    }),
  )
  const picked: Array<[ModelSelection | undefined, string | undefined]> = []
  cleanups.push(
    render(
      () => (
        <SessionModelPicker
          client={client}
          directory={directory}
          initialModel={{ providerID: "p", modelID: "a" }}
          initialVariant="high"
          onSelect={(m, v) => picked.push([m, v])}
        />
      ),
      document.body,
    ),
  )
  const details = document.querySelector("details")!
  details.open = true
  details.dispatchEvent(new Event("toggle"))
  await waitFor(() => !!document.querySelector("[data-slot=effort-slider-v2]"))
  const effort = document.querySelector<HTMLElement>("[data-slot=effort-slider-v2]")!
  expect(effort.hasAttribute("data-max")).toBe(true)
  expect(picked).toBeEmpty()
  effort.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }))
  expect(picked).toEqual([[{ providerID: "p", modelID: "a" }, "low"]])
  expect(effort.hasAttribute("data-max")).toBe(false)
  expect(details.open).toBe(true)
  document.querySelector<HTMLButtonElement>('[data-action="reset-effort"]')!.click()
  expect(effort.hasAttribute("data-unselected")).toBe(true)
  effort.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
  expect(details.open).toBe(false)
  expect(document.querySelector("[data-slot=effort-slider-v2-sparkles]")).toBeNull()
})

test("agent selection is scoped to this project and does not expose hidden agents or subagents", async () => {
  const requests: URL[] = []
  const client = clientFor((req) => {
    requests.push(new URL(req.url))
    return Response.json([
      { name: "build", mode: "primary" },
      { name: "plan", displayName: "Plan", mode: "all" },
      { name: "child", mode: "subagent" },
      { name: "private", mode: "primary", hidden: true },
    ])
  })
  const selected: Array<string | undefined> = []
  cleanups.push(
    render(
      () => (
        <SessionAgentPicker
          client={client}
          directory={directory}
          agent="build"
          onSelect={(agent) => selected.push(agent)}
        />
      ),
      document.body,
    ),
  )
  expect(requests).toBeEmpty()
  const details = document.querySelector("details")!
  details.open = true
  details.dispatchEvent(new Event("toggle"))
  await waitFor(() => !!document.querySelector("[data-slot=session-agent]"))
  const picker = document.querySelector<HTMLElement>("[data-slot=session-agent]")!
  const choices = [...picker.querySelectorAll<HTMLButtonElement>("[data-agent-id]")]
  // 2615e49e 起不再渲染「服务端默认」行：没有显式选择时按 redmind 展示并选中。
  expect(choices.map((choice) => choice.dataset.agentId)).toEqual(["build", "plan"])
  expect(requests.map((url) => [url.pathname, url.searchParams.get("directory")])).toEqual([["/agent", directory]])
  choices[1]!.click()
  expect(selected).toEqual(["plan"])
  expect(details.open).toBe(false)
})

test("the project row opens the existing local directory rather than navigating or invoking the picker", async () => {
  history.replaceState(null, "", "#code/proj_local")
  const project = { id: "proj_local", worktree: directory, sandboxes: [], time: { created: 1, updated: 1 } }
  const client = clientFor((r) => new URL(r.url).pathname === "/project" ? Response.json([project]) : Response.json([]))
  const opened: string[] = []
  let picks = 0
  let fail = false
  cleanups.push(render(() => (
    <GuiV2Shell
      connect={async () => client}
      serverKey="test-directory-row"
      chooseDirectory={async () => { picks++; return undefined }}
      openProjectDirectory={async (path) => {
        opened.push(path)
        if (fail) throw Error("Missing folder")
      }}
    />
  ), document.body))
  await waitFor(() => !!document.querySelector("[data-home-project]"))
  document.querySelector<HTMLButtonElement>("[data-home-project]")!.click()
  const arrow = () => document.querySelector<HTMLButtonElement>('[data-action="open-project-directory"]')
  await waitFor(() => !!arrow())
  arrow()!.click()
  await waitFor(() => opened.length === 1 && !arrow()!.disabled)
  expect(opened).toEqual([directory])
  expect(location.hash).toBe("#code/proj_local")
  expect(picks).toBe(0)
  fail = true
  arrow()!.click()
  await waitFor(() => !!document.querySelector(".workbench-project-open-error"))
  expect(opened).toEqual([directory, directory])
})
