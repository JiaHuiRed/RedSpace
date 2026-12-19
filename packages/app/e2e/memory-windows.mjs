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

async function snapshot(app) {
  const root = app.process().pid
  const roles = await app.evaluate(({ app }) => app.getAppMetrics().map(m => [m.pid, m.type]))
  const sidecar = await (await app.firstWindow()).evaluate(async () => (await window.api.getSidecarState()).pid)
  const role = new Map(roles)
  role.set(root, "main")
  if (sidecar) role.set(sidecar, "sidecar")
  assert.ok(Number.isSafeInteger(root) && root > 0)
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
  } finally {
    gate.resolve()
    await done
  }
  await delay(12000)
  await sample(app, "two-idle")
  await api("POST", "/instance/dispose", undefined, sibling)
  await sample(app, "second-disposed")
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
  const { stdout } = await exec("pwsh", [
    "-NoProfile", "-NonInteractive", "-File", "script/windows-process-snapshot.ps1",
    "-RootProcessId", String(app.process().pid), "-AsJson",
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
