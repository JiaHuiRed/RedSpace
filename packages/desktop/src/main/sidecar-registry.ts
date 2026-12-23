import { profileDirectory } from "@redcode-ai/core/profile"
import type { ChildEvent, ChildIdentity } from "@redcode-ai/core/sidecar-child"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { snapshot, terminate, validPid, type ProcessIdentity, type Target } from "./sidecar-process"

export function sidecarTreeFile() {
  return path.join(process.env.REDCODE_TEST_HOME ?? os.homedir(), profileDirectory(), "data", "sidecar-tree.json")
}

type LaunchWindow = { before: number; after: number }
export type Tree = LaunchWindow & { appPid: number; sidecarPid: number; children: ChildIdentity[] }

function validWindow(value: LaunchWindow) {
  return (
    Number.isSafeInteger(value?.before) &&
    Number.isSafeInteger(value.after) &&
    value.before > 0 &&
    value.after >= value.before &&
    value.after - value.before <= 60_000
  )
}

function validChild(child: ChildIdentity, tree: Tree) {
  return (
    validWindow(child) &&
    validPid(child.pid) &&
    child.pid !== tree.appPid &&
    child.pid !== tree.sidecarPid &&
    child.before >= tree.before &&
    (child.kind === "mcp" || child.kind === "managed")
  )
}

export function readSidecarTree(): Tree | undefined {
  try {
    const tree = JSON.parse(fs.readFileSync(sidecarTreeFile(), "utf8")) as Tree
    // Old PID-only records and incomplete files cannot establish ownership.
    if (
      !validWindow(tree) ||
      !validPid(tree.appPid) ||
      !validPid(tree.sidecarPid) ||
      tree.appPid === tree.sidecarPid ||
      !Array.isArray(tree.children)
    )
      return
    if (tree.children.every((child) => validChild(child, tree))) return tree
  } catch {
    // First startup or incomplete evidence. Never infer ownership from PPID alone.
  }
}

function persist(tree: Tree) {
  const file = sidecarTreeFile()
  const temp = file + "." + process.pid + ".tmp"
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(temp, JSON.stringify(tree))
    fs.renameSync(temp, file)
  } catch {
    // A disk error disables crash recovery, not this generation's in-memory cleanup.
  }
}

export function rememberSidecarTree(appPid: number, sidecarPid: number | undefined, before: number) {
  if (!validPid(sidecarPid) || !validPid(appPid) || sidecarPid === appPid) return
  const tree: Tree = { appPid, sidecarPid, before, after: Date.now(), children: [] }
  if (!validWindow(tree)) return
  persist(tree)
  return tree
}

export function recordChild(tree: Tree, event: ChildEvent) {
  const child = event.child
  if (!validChild(child, tree)) return
  if (event.state === "started") {
    tree.children = tree.children.filter((item) => item.pid !== child.pid)
    tree.children.push(child)
  } else if (event.state === "exited") {
    tree.children = tree.children.filter(
      (item) =>
        item.pid !== child.pid ||
        item.before !== child.before ||
        item.after !== child.after ||
        item.kind !== child.kind,
    )
  } else return
  persist(tree)
}

function matches(row: ProcessIdentity, window: LaunchWindow) {
  return Number.isSafeInteger(row.created) && window.before <= row.created && row.created <= window.after
}

export function cleanupTargets(tree: Tree, rows: ProcessIdentity[], stale: boolean): Target[] {
  const targets: Target[] = []
  const root = rows.find((row) => row.pid === tree.sidecarPid)
  if (root) {
    // A live PID in an ordinary exit callback, or a recycled PID on cold
    // start, cannot be assumed to be the sidecar generation being reaped.
    if (!stale || root.parent !== tree.appPid || !matches(root, tree)) return []
    targets.push({ ...root, descendants: false })
  }
  for (const child of tree.children) {
    if (!validChild(child, tree)) continue
    const row = rows.find((item) => item.pid === child.pid && item.parent === tree.sidecarPid)
    if (!row || row.created < (root?.created ?? tree.before) || !matches(row, child)) continue
    targets.push({ ...row, descendants: true })
  }
  return targets
}

export async function cleanupSidecar(tree: Tree, stale = false) {
  if (stale || tree.children.length) {
    const rows = await snapshot(tree.sidecarPid)
    await terminate(cleanupTargets(tree, rows, stale))
  }
  const saved = readSidecarTree()
  if (saved?.appPid === tree.appPid && saved.sidecarPid === tree.sidecarPid && saved.before === tree.before) {
    fs.rmSync(sidecarTreeFile(), { force: true })
  }
}

async function sweepStaleSidecarTree() {
  if (process.platform !== "win32") return
  const tree = readSidecarTree()
  if (!tree) return
  try {
    process.kill(tree.appPid, 0)
    return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") return
  }
  await cleanupSidecar(tree, true)
}

// Start at whenReady without blocking window creation. Await before spawning
// the next generation so an old MCP cannot still hold its port or file lock.
let sweepInFlight: Promise<void> | undefined

export function beginStaleSidecarSweep(): Promise<void> {
  sweepInFlight ??= sweepStaleSidecarTree().catch(() => {})
  return sweepInFlight
}
