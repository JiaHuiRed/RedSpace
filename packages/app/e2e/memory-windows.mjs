// Run from the checkout root on an isolated hosted Windows runner only.
// The sampler lives outside the measured subtree. Never log process command lines.
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { parse } from "jsonc-parser"

const exec = promisify(execFile)
const services = ["webqa", "web-search", "su-prememory", "mcp-process-mgmt"]
const byName = new Map(["node", "bun", "rg", "fff-mcp", "conhost", "cmd", "powershell", "pwsh"].map(n => [n, n]))

// On Windows the Playwright launcher can be cmd.exe. Use Electron's own Browser PID for
// every tree query so the wrapper is neither counted nor mistaken for the main process.
async function electronProcesses(app) {
  const roles = await app.evaluate(({ app }) => app.getAppMetrics().map(m => [m.pid, m.type]))
  const root = roles.find(([, type]) => type === "Browser")?.[0]
  assert.ok(Number.isSafeInteger(root) && root > 0, "Missing Electron Browser PID")
  return { root, roles }
}

async function snapshot(app) {
  const { root, roles } = await electronProcesses(app)
  const sidecar = await (await app.firstWindow()).evaluate(async () => (await window.api.getSidecarState()).pid)
  const role = new Map(roles)
  role.set(root, "main")
  if (sidecar) role.set(sidecar, "sidecar")
  const { stdout } = await exec("pwsh", ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $items = Get-CimInstance Win32_PerfRawData_PerfProc_Process
    $ids = [Collections.Generic.HashSet[uint32]]::new()
    [void]$ids.Add(${root})
    do {
      $size = $ids.Count
      foreach ($p in $items) {
        if ($ids.Contains($p.CreatingProcessID)) { [void]$ids.Add($p.IDProcess) }
      }
    } while ($ids.Count -gt $size)
    $items | Where-Object { $ids.Contains($_.IDProcess) } |
      Select-Object IDProcess, CreatingProcessID, Name, WorkingSetPrivate, PrivateBytes | ConvertTo-Json -Compress -AsArray
  `], { timeout: 15000, windowsHide: true })
  const rows = JSON.parse(stdout.trim()).map(p => ({
    pid: p.IDProcess, parent: p.CreatingProcessID,
    role: role.get(p.IDProcess) ?? byName.get(p.Name.toLowerCase().split("#")[0]) ?? "other",
    ws: Number(p.WorkingSetPrivate), commit: Number(p.PrivateBytes),
  }))
  assert.ok(rows.some(r => r.pid === root && r.ws > 0) && rows.some(r => r.pid === sidecar && r.commit > 0))
  return rows
}

export async function sample(app, phase) {
  await delay(3000)
  for (let i = 0; i < 5; i++) {
    const rows = await snapshot(app)
    console.log("RS_MEMORY " + JSON.stringify({ phase, i, rows }))
    if (i < 4) await delay(1000)
  }
}

async function catalog(api, directory, label) {
  for (let i = 0; i < 75; i++) {
    const reply = await api("GET", "/mcp", undefined, directory)
    const status = services.map(key => reply[key]?.status)
    if (status.every(s => s === "connected" || s === "deferred")) {
      if (label === "first-warm" || label === "same-project" || label === "second-warm")
        assert.deepEqual(status, services.map(() => "deferred"))
      console.log("RS_CATALOG " + JSON.stringify({ label, services, status }))
      return
    }
    if (status.includes("failed") || i === 74) throw Error("MCP startup: " + JSON.stringify({ label, services, status }))
    await delay(400)
  }
}

// Only repository-owned servers. Do not install fff, markitdown or run network searches.
export async function seedTools(api, fixture, project, sibling) {
  const errors = []
  const seed = parse(await readFile("seed/redcode.home.jsonc", "utf8"), errors, { allowTrailingComma: true })
  assert.deepEqual(errors, [])
  const mcp = {}
  for (const key of services) {
    const entry = seed.mcp[key]
    assert.equal(entry.type, "local")
    assert.equal(entry.cwd, "$REDCODE_ROOT")
    mcp[key] = { ...entry, cwd: process.cwd() }
  }
  mcp["su-prememory"].environment = { SUPERMEMORY_DIR: path.join(fixture, "memory-fixture") }
  await api("PATCH", "/global/config", { mcp })
  await catalog(api, project, "first-cold")
  await catalog(api, sibling, "second-cold")
}

export async function benchmark({ app, api, project, sibling, hold }) {
  await catalog(api, project, "first-warm")
  await sample(app, "one-project")
  const sessions = []
  for (const dir of [project, project, sibling]) {
    const session = await api("POST", "/session", { title: "Benchmark " + sessions.length, mode: "code" }, dir)
    sessions.push({ dir, id: session.id })
    if (sessions.length === 2) {
      await catalog(api, project, "same-project")
      await sample(app, "same-project-two")
    }
  }
  await catalog(api, sibling, "second-warm")
  await sample(app, "two-projects")
  const gate = Promise.withResolvers()
  hold.release = gate.promise
  const sends = [sessions[0], sessions[2]].map(({ dir, id }, i) => api("POST", `/session/${id}/message`, {
    model: { providerID: "localbench", modelID: "local-coder" },
    parts: [{ type: "text", text: "MEMORY_RUN_" + i }],
  }, dir))
  const done = Promise.all(sends)
  done.catch(() => {})
  try {
    for (let i = 0; i < 200 && hold.pending.size !== 2; i++) await delay(100)
    assert.equal(hold.pending.size, 2, "Both project requests must reach the local provider")
    await sample(app, "two-active")
    // Inspect existing counters only. Leave the Windows process probe until all A/B samples are complete.
    const active = await runtimeStats(api)
    assert.ok(active.instances.registered >= 2)
    assert.ok(active.sessions.busy >= 2, "Both held sessions must be visible in global counters")
    assert.ok(active.mcp.deferred >= 2 * services.length, "Both deferred catalogs must be counted")
    console.log("RS_RUNTIME " + JSON.stringify({
      phase: "active", instances: active.instances, mcp: active.mcp, busy: active.sessions.busy,
    }))
  } finally {
    gate.resolve()
    await done
  }
  await delay(12000)
  await sample(app, "two-idle")
  const idle = await runtimeStats(api)
  await api("POST", "/instance/dispose", undefined, sibling)
  await sample(app, "second-disposed")
  const disposed = await runtimeStats(api)
  assert.equal(disposed.instances.registered, idle.instances.registered - 1)
  assert.equal(disposed.mcp.deferred, idle.mcp.deferred - services.length)
  console.log("RS_RUNTIME " + JSON.stringify({
    phase: "second-disposed", instances: disposed.instances, mcp: disposed.mcp, busy: disposed.sessions.busy,
  }))
}

// Exact numeric/boolean fields also guard against returning prompts, workspace paths or credentials.
const counters = {
  server: ["uptimeSeconds", "rssBytes", "heapUsedBytes", "heapTotalBytes", "externalBytes"],
  instances: ["registered"],
  mcp: ["local", "remote", "connecting", "deferred", "failed", "disabled"],
  lsp: ["connected", "starting", "broken"],
  pty: ["running", "exited", "subscribers", "bufferChars"],
  background: ["running", "tasks"],
  sessions: ["busy", "retry", "permissions", "questions"],
  recorder: [
    "pending", "capacity", "dropped", "batches", "lastWriteMs", "cleanupFailures", "cleanupDeleted",
    "cleanupActive", "ready", "configFailed",
  ],
}
const flags = new Set(["cleanupActive", "ready", "configFailed"])
const numeric = n => Number.isFinite(n) && n >= 0
function fields(value, expected) {
  assert.ok(value && Object.keys(value).length === expected.length && expected.every(k => Object.hasOwn(value, k)),
    "Unexpected runtime payload fields")
}

async function runtimeStats(api) {
  const stats = await api("GET", "/global/runtime-stats")
  fields(stats, ["sampledAt", ...Object.keys(counters)])
  assert.ok(Number.isSafeInteger(stats.sampledAt) && Math.abs(Date.now() - stats.sampledAt) < 60000)
  for (const [group, names] of Object.entries(counters)) {
    fields(stats[group], names)
    for (const name of names) {
      const value = stats[group][name]
      assert.ok(flags.has(name) ? typeof value === "boolean" : numeric(value), `Invalid runtime counter ${group}.${name}`)
    }
  }
  assert.ok(stats.instances.registered >= 1)
  assert.ok(stats.server.rssBytes > 0 && stats.server.heapUsedBytes > 0 && stats.server.heapTotalBytes > 0)
  assert.ok(stats.recorder.capacity > 0 && stats.recorder.pending <= stats.recorder.capacity)
  return stats
}

const roles = new Set([
  "main", "renderer", "server", "gpu", "network", "utility", "crash-reporter", "electron", "pet-host", "pet-child",
  "job-runner", "webqa", "web-search", "local-memory", "process-manager", "fff-mcp", "markitdown-mcp",
  "node", "bun", "python", "rg", "git", "godot", "conhost", "cmd", "powershell", "pwsh", "bash", "other",
])
const processFields = new Set(["pid", "parentPid", "role", "workingSetBytes", "privateWorkingSetBytes", "privateBytes"])

async function desktopSample(page, scope) {
  const { sample, shared } = await page.evaluate(async mode => {
    const requests = await Promise.all([0, 1, 2].map(() => window.api.getRuntimeSnapshot(mode)))
    const sample = requests[0]
    const cached = await window.api.getRuntimeSnapshot(mode)
    return { sample, shared: [...requests, cached].every(r => r.sampledAt === sample.sampledAt) }
  }, scope)
  assert.ok(shared, "Concurrent and immediately repeated probes must share one sample")
  fields(sample, ["sampledAt", "scope", "treeAvailable", "processes"])
  assert.ok(Number.isSafeInteger(sample.sampledAt) && Math.abs(Date.now() - sample.sampledAt) < 60000)
  assert.ok(sample.scope === scope && sample.treeAvailable === true)
  assert.ok(Array.isArray(sample.processes) && sample.processes.length > 0)
  const byPid = new Map()
  for (const row of sample.processes) {
    assert.ok(Object.keys(row).every(k => processFields.has(k)) && roles.has(row.role), "Unexpected process metadata")
    assert.ok(Number.isSafeInteger(row.pid) && row.pid > 0 && !byPid.has(row.pid))
    assert.ok(row.parentPid === undefined || Number.isSafeInteger(row.parentPid))
    assert.ok(numeric(row.workingSetBytes))
    assert.ok(row.privateBytes === undefined || numeric(row.privateBytes))
    assert.ok(row.privateWorkingSetBytes === undefined || (scope === "tree" && numeric(row.privateWorkingSetBytes)))
    byPid.set(row.pid, row)
  }
  return byPid
}

// Runs after the original scenarios. Reopen the disposed project without starting its tools.
export async function verifyRuntime(app, api, project, sibling) {
  await catalog(api, sibling, "second-warm")
  const current = await api("GET", "/mcp", undefined, project)
  for (const key of services) {
    assert.equal(current[key]?.status, key === "mcp-process-mgmt" ? "connected" : "deferred")
  }
  const stats = await runtimeStats(api)
  assert.ok(stats.instances.registered >= 2)
  assert.ok(stats.mcp.local >= 1 && stats.mcp.deferred >= 2 * services.length - 1)

  // open() has already awaited initialization on this V2 main frame.
  const page = await app.firstWindow()
  const light = await desktopSample(page, "electron")
  const tree = await desktopSample(page, "tree")
  const external = await snapshot(app)
  const manager = (await processRoles(app)).find(r => r.Role === "Process manager")
  assert.ok(manager && !light.has(manager.PID), "The lightweight snapshot must exclude external tools")
  assert.ok(tree.get(manager.PID)?.role === "process-manager")
  const { root } = await electronProcesses(app)
  const sidecar = external.find(r => r.role === "sidecar")?.pid
  const native = await app.browserWindow(page)
  const renderer = await native.evaluate(win => win.webContents.getOSProcessId()).finally(() => native.dispose())
  // Compare stable PIDs with the independent CI sampler. Other children and byte totals can fluctuate.
  for (const [pid, role] of [[root, "main"], [sidecar, "server"], [renderer, "renderer"]]) {
    assert.ok(light.get(pid)?.role === role && light.get(pid).workingSetBytes > 0, `Missing Electron ${role}`)
    const row = tree.get(pid)
    const reference = external.find(r => r.pid === pid)
    assert.ok(row?.role === role && reference?.ws > 0, `Missing Windows ${role}`)
    assert.ok(row.privateWorkingSetBytes > 0 && row.privateBytes > 0 && row.workingSetBytes > 0)
    // A wide range catches KiB/byte conversion mistakes without requiring equal samples.
    assert.ok(row.privateWorkingSetBytes > reference.ws / 64 && row.privateWorkingSetBytes < reference.ws * 64)
    assert.ok(row.privateBytes > reference.commit / 64 && row.privateBytes < reference.commit * 64)
  }
  assert.ok(![...tree.values()].some(r => r.parentPid === root && ["pwsh", "powershell"].includes(r.role)),
    "The Windows sampler must exclude itself")

  await page.locator(".gui-v2-settings-head .gui-v2-settings-icon-button").click({ timeout: 15000 })
  await page.locator("dialog.gui-v2-settings").waitFor({ state: "hidden", timeout: 15000 })
  const flight = page.locator('[data-action="rail-flight"]')
  if (!(await flight.isVisible())) await page.locator('[data-action="toggle-sidebar"]').click()
  await flight.click({ timeout: 15000 })
  await page.locator('[data-action="flight-runtime"]').click({ timeout: 15000 })
  await page.getByTestId("flight-server").waitFor({ timeout: 15000 })
  await page.locator('[data-testid="flight-desktop"][data-scope="electron"]').waitFor({ timeout: 15000 })
  await page.locator('[data-action="flight-tree"]').click({ timeout: 15000 })
  await page.locator('[data-testid="flight-desktop"][data-scope="tree"]').waitFor({ timeout: 20000 })
  const value = await page.getByTestId("flight-private-ws").innerText({ timeout: 15000 })
  // Read the same cached sample as the panel, even if the first IPC probe has expired.
  const displayed = await page.evaluate(async () => (await window.api.getRuntimeSnapshot("tree")).processes)
  const measured = displayed.filter(r => r.privateWorkingSetBytes !== undefined)
  const privateMiB = measured.length === displayed.length
    ? measured.reduce((sum, r) => sum + r.privateWorkingSetBytes, 0) / 1048576
    : undefined
  assert.equal(value.trim(), privateMiB === undefined ? "—" : privateMiB.toFixed(1) + " MiB")
  await page.locator('[data-action="flight-electron"]').click({ timeout: 15000 })
  await page.locator('[data-testid="flight-desktop"][data-scope="electron"]').waitFor({ timeout: 15000 })
  assert.equal(await page.getByTestId("flight-process-changes").count(), 0, "Do not compare different scopes")
  console.log("RS_RUNTIME " + JSON.stringify({
    phase: "first-use", instances: stats.instances, mcp: stats.mcp, electron: light.size, tree: displayed.length,
    measured: measured.length, privateMiB, serverRssMiB: stats.server.rssBytes / 1048576,
  }))
}

export async function verifyFirstUse(api, project, app) {
  const status = await api("GET", "/mcp", undefined, project)
  for (const key of services) {
    assert.equal(status[key]?.status, key === "mcp-process-mgmt" ? "connected" : "deferred")
  }
  console.log("A real cached tool ran successfully. Only its own MCP service started.")
  const rows = await processRoles(app)
  console.log("RS_ROLES " + JSON.stringify(rows))
  assert.equal(rows.filter(r => r.Role === "Process manager").length, 1)
  assert.ok(rows.some(r => r.Role === "Renderer" && r.PrivateWS_MiB > 0))
}

async function processRoles(app) {
  const { root } = await electronProcesses(app)
  const { stdout } = await exec("pwsh", [
    "-NoProfile", "-NonInteractive", "-File", "script/windows-process-snapshot.ps1",
    "-RootProcessId", String(root), "-AsJson",
  ], { timeout: 15000, windowsHide: true })
  return JSON.parse(stdout.trim())
}

// This is deliberately outside the nine A/B stages. Compare with the same
// settings screen open and no TUI source. Exercise the real settings control.
export async function verifyPetLifetime(app) {
  const page = await app.firstWindow()
  await page.locator('[data-action="open-settings"]').click({ timeout: 15000 })
  await page.locator('.gui-v2-settings [data-section="general"]').click({ timeout: 15000 })
  const toggle = page.locator('[data-action="settings-desktop-pet"]')
  await toggle.waitFor({ state: "attached", timeout: 15000 })
  assert.ok(await toggle.isChecked())
  const before = await processRoles(app)
  const pet = before.find(r => r.Role === "Pet host")
  assert.ok(pet, "Expected the desktop pet to be running")
  const children = before.filter(r => r.Parent === pet.PID)
  await toggle.uncheck({ timeout: 15000 })
  await delay(18000)
  const after = await processRoles(app)
  console.log("RS_PET " + JSON.stringify({ before, after }))
  assert.ok(!after.some(r => r.Role === "Pet host"))
  const pids = [pet, ...children].map(row => row.PID)
  assert.ok(pids.every(pid => Number.isSafeInteger(pid) && pid > 0))
  const remaining = await exec("pwsh", [
    "-NoProfile", "-NonInteractive", "-Command",
    "(@(Get-Process | Where-Object { $_.Id -in @(" + pids.join(",") + ") })).Count",
  ], { timeout: 15000, windowsHide: true })
  assert.equal(remaining.stdout.trim(), "0", "The old pet subtree must also be gone outside the app tree")
  await page.evaluate(() => window.api.desktopPet.activate())
  await delay(2000)
  assert.ok(!(await processRoles(app)).some(r => r.Role === "Pet host"))
  await toggle.check({ timeout: 15000 })
  for (let i = 0; i < 16; i++) {
    await delay(750)
    const current = await processRoles(app)
    const host = current.find(r => r.Role === "Pet host")
    if (host && current.some(r => r.Parent === host.PID && r.Role === "Renderer")) {
      assert.equal(current.filter(r => r.Role === "Pet host").length, 1)
      console.log("The disabled pet host exited, stayed stopped on activation and reopened on demand.")
      return
    }
  }
  assert.fail("The pet did not return after enabling it")
}
