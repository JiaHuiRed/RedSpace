import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import { homedir, tmpdir } from "node:os"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { snapshot, terminate } from "./sidecar-process"
import path from "node:path"

import {
  cleanupSidecar,
  cleanupTargets,
  readSidecarTree,
  recordChild,
  rememberSidecarTree,
  sidecarTreeFile,
  type Tree,
} from "./sidecar-registry"

const original = process.env.REDCODE_TEST_HOME

afterEach(() => {
  if (original === undefined) delete process.env.REDCODE_TEST_HOME
  else process.env.REDCODE_TEST_HOME = original
})

describe("sidecar tree registry file", () => {
  test("follows REDCODE_TEST_HOME so isolated instances never touch the live registration", () => {
    process.env.REDCODE_TEST_HOME = "D:\\redcode-fixture-home"
    expect(sidecarTreeFile()).toBe(path.join("D:\\redcode-fixture-home", ".redcode", "data", "sidecar-tree.json"))
  })

  test("falls back to the user home for normal runs", () => {
    delete process.env.REDCODE_TEST_HOME
    expect(sidecarTreeFile()).toBe(path.join(homedir(), ".redcode", "data", "sidecar-tree.json"))
  })
})

const mcp = { pid: 31, kind: "mcp" as const, before: 110, after: 115 }
const managed = { pid: 32, kind: "managed" as const, before: 120, after: 125 }
const tree: Tree = { appPid: 10, sidecarPid: 20, before: 100, after: 105, children: [mcp, managed] }
const rows = [
  { pid: 30, parent: 20, created: 90 },
  { pid: 31, parent: 20, created: 112 },
  { pid: 33, parent: 20, created: 120 }, // retained renderer
  { pid: 32, parent: 20, created: 125 },
]

test("exit, crash and restart only reap registered MCP and managed child trees", () => {
  for (const stale of [false, true]) {
    expect(cleanupTargets(tree, rows, stale)).toEqual([
      { ...rows[1], descendants: true },
      { ...rows[3], descendants: true },
    ])
  }
  const root = { pid: 20, parent: 10, created: 101 }
  expect(cleanupTargets(tree, [...rows, root], true)).toEqual([
    { ...root, descendants: false },
    { ...rows[1], descendants: true },
    { ...rows[3], descendants: true },
  ])
  expect(cleanupTargets(tree, [...rows, root], false)).toEqual([])
})

test("unverified timestamps, PPIDs, reused roots and child PIDs fail closed", () => {
  for (const created of [99, 1135, NaN]) {
    expect(cleanupTargets(tree, [{ pid: 31, parent: 20, created }], false)).toEqual([])
    expect(cleanupTargets(tree, [...rows, { pid: 20, parent: 10, created }], true)).toEqual([])
  }
  expect(cleanupTargets(tree, [{ pid: 31, parent: 22, created: 112 }], true)).toEqual([])
  expect(cleanupTargets(tree, [...rows, { pid: 20, parent: 22, created: 101 }], true)).toEqual([])
})

test("a late exit cannot remove a newer registration and a legacy file grants no permission", async () => {
  const home = fs.mkdtempSync(path.join(tmpdir(), "sidecar-test-"))
  process.env.REDCODE_TEST_HOME = home
  try {
    const first = rememberSidecarTree(10, 20, Date.now())!
    const old = { ...mcp, before: first.after, after: first.after }
    const current = { ...old, before: first.after + 1, after: first.after + 2 }
    recordChild(first, { type: "sidecar-child", child: old, state: "started" })
    recordChild(first, { type: "sidecar-child", child: current, state: "started" })
    recordChild(first, { type: "sidecar-child", child: old, state: "exited" })
    expect(readSidecarTree()?.children).toEqual([current])
    recordChild(first, { type: "sidecar-child", child: current, state: "exited" })
    expect(readSidecarTree()?.children).toEqual([])
    const next = rememberSidecarTree(10, 21, Date.now())
    await cleanupSidecar(first)
    expect(readSidecarTree()).toEqual(next)
    fs.writeFileSync(sidecarTreeFile(), JSON.stringify({ appPid: 10, sidecarPid: 21 }))
    expect(readSidecarTree()).toBeUndefined()
    fs.writeFileSync(sidecarTreeFile(), JSON.stringify({ ...tree, children: [{ ...mcp, kind: "keep" }] }))
    expect(readSidecarTree()).toBeUndefined()
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

if (process.platform === "win32") {
  test("real Windows creation times protect a retained sibling and reject a stale birth time", async () => {
    const children = []
    try {
      for (const kind of ["mcp", "managed", "keep"] as const) {
        const before = Date.now()
        const proc = spawn("node", ["-e", "setTimeout(() => {}, 30000)"], {
          windowsHide: true,
          stdio: "ignore",
          detached: kind !== "mcp",
        })
        children.push({ proc, before, after: Date.now(), kind })
        await once(proc, "spawn")
      }
      const current: Tree = {
        appPid: process.ppid,
        sidecarPid: process.pid,
        before: children[0]!.before - 1000,
        after: children[0]!.before,
        children: children.flatMap(({ proc, kind, before, after }) =>
          kind === "keep" ? [] : [{ pid: proc.pid!, kind, before, after }],
        ),
      }
      const rows = (await snapshot(process.pid)).filter((row) => row.pid !== process.pid)
      const targets = cleanupTargets(current, rows, false)
      expect(targets.map((target) => target.pid)).toEqual(children.slice(0, 2).map(({ proc }) => proc.pid!))
      await terminate(targets.map((target) => ({ ...target, created: target.created - 1000 })))
      expect(children.every(({ proc }) => proc.exitCode === null)).toBe(true)
      const exits = children.slice(0, 2).map(({ proc }) => once(proc, "exit"))
      await terminate(targets)
      await Promise.all(exits)
      expect(children[2]!.proc.exitCode).toBeNull()
      expect(children[2]!.proc.signalCode).toBeNull()
    } finally {
      for (const { proc } of children) proc.kill()
    }
  }, 25_000)
}
