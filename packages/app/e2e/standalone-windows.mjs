// Runs against an installed EXE on a fresh hosted Windows runner.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { homedir } from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { _electron, expect } from "@playwright/test"

if (process.platform !== "win32" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") {
  throw new Error("This test needs a disposable GitHub-hosted Windows profile")
}
const exe = path.resolve(process.argv[2])
const home = homedir()
const globalRoot = path.join(home, ".redspace")
const legacy = path.join(home, ".redcode")
assert.ok(!existsSync(globalRoot) && !existsSync(legacy), "This runner already has a user profile")
const fixture = await mkdtemp(path.join(process.env.RUNNER_TEMP, "redspace-project-"))
await mkdir(path.join(fixture, ".git")) // An incomplete ancestor must not own the selected folders.
const project = path.join(fixture, "first")
const sibling = path.join(fixture, "second")
await Promise.all([mkdir(project), mkdir(sibling)])
const projectRoot = path.join(project, ".redspace")
const globalMemory = path.join(globalRoot, "MEMORY.md")
const projectMemory = path.join(projectRoot, "MEMORY.md")
const taskFile = path.join(project, "label.txt")
const resources = path.join(path.dirname(exe), "resources", "redspace")
const reference = path.join(resources, "skill", "memory", "references", "redspace.md")
const oldDB = path.join(legacy, "data", "redcode.db")
await mkdir(path.dirname(oldDB), { recursive: true })
await mkdir(path.join(project, ".redcode"))
const sentinels = [oldDB, path.join(legacy, "MEMORY.md"), path.join(project, ".redcode", "MEMORY.md"), path.join(project, "redcode.jsonc")]
for (const file of sentinels) await writeFile(file, "development sentinel")
await writeFile(taskFile, "status=pending\n")

const steps = [
  ["skill", { name: "memory" }],
  ["read", { filePath: reference }],
  ["read", { filePath: taskFile }],
  ["write", { filePath: taskFile, content: "status=ready\n" }],
  ["write", { filePath: projectMemory, content: "# Project memory\nRelease labels use amber.\n" }],
  ["write", { filePath: globalMemory, content: "# Global memory\nUse a short final summary.\n" }],
]
let index = 0
let replayedMemory = false
const memory = process.argv.includes("--memory") ? await import("./memory-windows.mjs") : undefined
const hold = { pending: new Set(), probe: "mcp-process-mgmt_list_processes" }
const provider = createServer(async (request, response) => {
  let raw = ""
  for await (const chunk of request) raw += chunk
  const body = JSON.parse(raw)
  const messages = JSON.stringify(body.messages)
  const tools = body.tools?.map((item) => item.function.name) ?? []
  const marker = messages.match(/MEMORY_RUN_[01]/)?.[0]
  if (marker && tools.length && hold.release) {
    hold.pending.add(marker)
    await hold.release
  }
  const recall = messages.includes("Recall the saved preferences")
  if (recall && tools.length) {
    replayedMemory ||= messages.includes("Release labels use amber.") && messages.includes("Use a short final summary.")
  }
  const step = !recall && tools.length && messages.includes("status=pending") ? steps[index] : undefined
  const delta = { role: "assistant" }
  if (memory && tools.length && messages.includes("MEMORY_FIRST_USE") && !hold.probed) {
    assert.ok(tools.includes(hold.probe), "A deferred tool must be exposed to the model")
    assert.ok(!tools.includes("mcp-process-mgmt_pty_resize"), "The disabled tool must remain hidden")
    hold.probed = true
    delta.tool_calls = [{ index: 0, id: "probe", type: "function", function: { name: hold.probe, arguments: "{}" } }]
  } else if (step) {
    assert.ok(tools.includes(step[0]), `Tool missing from the request: ${step[0]}`)
    index++
    delta.tool_calls = [{ index: 0, id: `call${index}`, type: "function", function: { name: step[0], arguments: JSON.stringify(step[1]) } }]
  } else delta.content = "Done."
  response.writeHead(200, { "content-type": "text/event-stream" })
  for (const [part, finish] of [[delta, null], [{}, delta.tool_calls ? "tool_calls" : "stop"]]) {
    response.write(`data: ${JSON.stringify({ id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model: "local-coder", choices: [{ index: 0, delta: part, finish_reason: finish }] })}\n\n`)
  }
  response.end("data: [DONE]\n\n")
})
provider.listen(0, "127.0.0.1")
await once(provider, "listening")
let desktop
async function open({ firstLaunch = false } = {}) {
  desktop = await _electron.launch({
    executablePath: exe, args: [], cwd: project, timeout: 90000,
    env: { ...process.env, REDCODE_DB: oldDB, REDCODE_CONFIG: path.join(project, "redcode.jsonc") },
  })
  const page = await desktop.firstWindow({ timeout: 90000 })
  await page.waitForURL(
    (url) => url.protocol === "oc:" && url.host === "renderer" && url.pathname === "/v2.html",
    { timeout: 90000 },
  )
  await page.locator("#root:not([inert]) [data-component=gui-v2]").waitFor({ state: "visible", timeout: 90000 })
  // A rendered workbench inside a hidden or minimized native window is not usable.
  const native = await desktop.browserWindow(page)
  try {
    await expect.poll(() => native.evaluate((win) => win.isVisible() && !win.isMinimized()), {
      message: "The V2 renderer must belong to a visible desktop window",
      timeout: 15000,
    }).toBe(true)
  } finally {
    await native.dispose()
  }
  if (firstLaunch) await page.locator("[data-component=workbench-home]").waitFor({ state: "visible", timeout: 90000 })
  const status = await page.evaluate(async () => {
    const sidecar = await window.api.getSidecarState()
    const gateway = await window.api.getMobileGatewayStatus()
    return {
      phase: sidecar.phase,
      running: gateway.running,
      approval: typeof window.api.delegateMobileGatewayApproval,
      revoke: typeof window.api.stopMobileGatewayApproval,
    }
  })
  assert.deepEqual(status, { phase: "running", running: false, approval: "function", revoke: "function" })
  console.log("Electron displayed the V2 workbench in a visible native window with a running sidecar and an idle mobile gateway.")
  const server = await page.evaluate(() => window.api.awaitInitialization(() => {}))
  const authorization = "Basic " + Buffer.from(`${server.username ?? "redcode"}:${server.password}`).toString("base64")
  return async (method, route, data, directory = project) => {
    const url = new URL(route, server.url)
    url.searchParams.set("directory", directory)
    const res = await fetch(url, { method, headers: { authorization, "content-type": "application/json" }, body: data && JSON.stringify(data), signal: AbortSignal.timeout(90000) })
    const text = await res.text()
    assert.ok(res.ok, `${method} ${route}: ${res.status} ${text.slice(0, 300)}`)
    return text && JSON.parse(text)
  }
}
async function turn(api, text, permission) {
  const session = await api("POST", "/session", { title: "Installation test" })
  const send = api("POST", `/session/${session.id}/message`, { model: { providerID: "localbench", modelID: "local-coder" }, parts: [{ type: "text", text }] })
  let finished = false
  send.then(() => { finished = true }, () => { finished = true })
  while (!finished) {
    for (const request of await api("GET", "/permission")) {
      assert.equal(request.sessionID, session.id)
      assert.ok(permission ? request.permission === permission : ["external_directory", "read", "edit", "skill"].includes(request.permission))
      await api("POST", `/permission/${request.id}/reply`, { reply: "once" })
    }
    if (!finished) await delay(100)
  }
  await send
  const messages = await api("GET", `/session/${session.id}/message`)
  return { session, tools: messages.flatMap((m) => m.parts.filter((p) => p.type === "tool")) }
}
try {
  const api = await open({ firstLaunch: true })
  if (memory) await memory.sample(desktop, "clean-install")
  const link = "redspace://open-project?" + new URLSearchParams({ directory: project })
  const second = spawn(exe, [link], { cwd: project })
  assert.equal((await once(second, "exit"))[0], 0)
  for (let i = 0; !existsSync(projectRoot) && i < 300; i++) await delay(100)
  assert.ok(existsSync(projectRoot), "Opening the project did not initialize its profile")
  assert.ok(existsSync(globalRoot) && !existsSync(globalMemory) && !existsSync(projectMemory))
  const info = await api("GET", "/path")
  assert.equal(path.normalize(info.config), globalRoot)
  assert.equal(path.normalize(info.worktree), project)
  const first = await api("GET", "/project/current")
  const secondProject = await api("GET", "/project/current", undefined, sibling)
  assert.notEqual(first.id, secondProject.id)
  assert.ok(!existsSync(path.join(fixture, ".redspace")))
  const repo = path.join(fixture, "source")
  execFileSync("git", ["init", "--quiet", repo])
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-C", repo, "commit", "--quiet", "--allow-empty", "-m", "fixture"])
  const head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()
  const oldProjectId = path.join(repo, ".git", "redcode")
  await writeFile(oldProjectId, "development sentinel")
  assert.equal((await api("GET", "/project/current", undefined, repo)).id, head)
  assert.equal(await readFile(oldProjectId, "utf8"), "development sentinel")
  assert.ok(existsSync(path.join(repo, ".redspace")))
  const skill = (await api("GET", "/skill")).find((s) => s.name === "memory")
  assert.equal(path.normalize(skill.location), path.join(resources, "skill", "memory", "SKILL.md"))
  const model = "localbench/local-coder"
  await api("PATCH", "/global/config", {
    model, small_model: model, provider: { localbench: {
      name: "Local fixture", npm: "@ai-sdk/openai-compatible", env: [],
      options: { baseURL: `http://127.0.0.1:${provider.address().port}/v1`, apiKey: "fixture" },
      models: { "local-coder": { name: "Local coder", tool_call: true, limit: { context: 32768, output: 2048 } } },
    } },
  })
  const { session, tools } = await turn(api, "Update label.txt from status=pending to status=ready. Remember the project label convention and my cross-project summary preference using the memory skill.")
  assert.deepEqual(tools.map((t) => [t.tool, t.state.status]), steps.map(([name]) => [name, "completed"]))
  assert.equal((await readFile(taskFile, "utf8")).trim(), "status=ready")
  assert.match(await readFile(projectMemory, "utf8"), /amber/)
  assert.match(await readFile(globalMemory, "utf8"), /short final summary/)
  await desktop.close()
  desktop = undefined
  const restarted = await open()
  const page = await desktop.firstWindow()
  await page.evaluate((hash) => { location.hash = hash }, `#code/${first.id}/${session.id}`)
  const reader = page.locator('main [data-component="session-reader"]')
  await expect(reader).toHaveAttribute("data-state", "ready", { timeout: 30000 })
  await expect(reader.locator('[data-slot="row"]').filter({ hasText: "Update label.txt from status=pending" })).toBeVisible()
  await expect(reader.locator('[data-slot="row"]').getByText("Done.", { exact: true })).toBeVisible()
  console.log("The restarted Electron reader displayed the stored user request and its completed reply.")
  await turn(restarted, "Recall the saved preferences in a new session.")
  assert.ok(replayedMemory)
  assert.ok((await stat(path.join(globalRoot, "data", "redspace.db"))).size > 0)
  for (const file of sentinels) assert.equal(await readFile(file, "utf8"), "development sentinel")
  console.log("Installed desktop opened an empty project, completed a tool-driven task and restored both memories after restart.")
  if (memory) {
    await memory.sample(desktop, "stock-two")
    await memory.seedTools(restarted, fixture, project, sibling)
    await memory.sample(desktop, "cold-tools")
    await desktop.close()
    desktop = undefined
    const measured = await open()
    await memory.benchmark({ app: desktop, api: measured, project, sibling, hold })
    // Exercise the first real tool only after the last comparable snapshot.
    const probe = await turn(measured, "MEMORY_FIRST_USE", hold.probe)
    assert.deepEqual(probe.tools.map(t => [t.tool, t.state.status]), [[hold.probe, "completed"]])
    await memory.verifyFirstUse(measured, project, desktop)
    await memory.verifyPetLifetime(desktop)
    await memory.verifyRuntime(desktop, measured, project, sibling)
  }
} finally {
  try { await desktop?.close() } finally { provider.closeAllConnections(); provider.close() }
}
