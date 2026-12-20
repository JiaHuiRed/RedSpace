import { describe, expect, test } from "bun:test"
import { createDesktopSampler, sampleForWorkbench } from "./runtime-snapshot"
import { readWindowsTree } from "./windows-runtime"

const memory = { workingSetSize: 123, privateBytes: 89, peakWorkingSetSize: 234 }
const source = {
  rootPid: 1,
  serverPid: () => 3,
  metrics: () => [
    { pid: 1, type: "Browser" as const, memory },
    { pid: 2, type: "Tab" as const, name: "private title", memory },
    { pid: 3, type: "Utility" as const, memory },
    { pid: 4, type: "GPU" as const, memory },
    { pid: 5, type: "Utility" as const, serviceName: "network.mojom.NetworkService", memory },
    { pid: 6, type: "Utility" as const, name: "private name", memory: { workingSetSize: 32, peakWorkingSetSize: 64 } },
  ],
}
function row(pid: number, parentPid: number, role = "other") {
  return { pid, parentPid, role, workingSetBytes: 100, privateWorkingSetBytes: 75, privateBytes: 150 }
}

describe("desktop runtime snapshots", () => {
  test("electron reads are local, bounded and do not start a tree query", async () => {
    let reads = 0
    let time = 1
    const sample = createDesktopSampler({
      ...source,
      elapsed: () => time,
      metrics: () => {
        reads++
        return source.metrics()
      },
      tree: async () => {
        throw new Error("unexpected probe")
      },
    })
    const snapshot = await sample("electron")
    expect(snapshot.treeAvailable).toBe(true)
    expect(snapshot.scope).toBe("electron")
    expect(snapshot.processes.map((p) => p.role)).toEqual(["main", "renderer", "server", "gpu", "network", "utility"])
    expect(snapshot.processes[1]).toEqual({ pid: 2, role: "renderer", workingSetBytes: 125952, privateBytes: 91136 })
    expect(snapshot.processes[5]!.privateBytes).toBeUndefined()
    expect(snapshot.processes[0]!.privateWorkingSetBytes).toBeUndefined()
    expect(JSON.stringify(snapshot)).not.toContain("private title")
    expect(await sample("electron")).toBe(snapshot)
    expect(reads).toBe(1)
    time += 1000
    expect(await sample("electron")).not.toBe(snapshot)
    expect(reads).toBe(2)
  })

  test("uses one Windows table for byte counts, excluding unrelated PIDs even with stale parent links", async () => {
    const sample = createDesktopSampler({
      ...source,
      tree: async () => [
        row(1, 7),
        row(2, 1),
        row(3, 1, "utility"),
        { ...row(7, 3, "process-manager"), privateWorkingSetBytes: null, privateBytes: "180" },
        row(8, 1, "pet-host"),
        row(9, 8, "renderer"),
        { ...row(10, 7, "private path"), commandLine: "private command", privateBytes: null },
        row(11, 999, "godot"),
      ],
    })
    const snapshot = await sample("tree")
    expect(snapshot.scope).toBe("tree")
    expect(snapshot.processes).toHaveLength(7)
    const byPid = new Map(snapshot.processes.map((p) => [p.pid, p]))
    expect(byPid.get(1)).toEqual(row(1, 7, "main"))
    expect(byPid.get(2)).toEqual(row(2, 1, "renderer"))
    expect(byPid.get(3)).toEqual(row(3, 1, "server"))
    expect(byPid.get(7)!.role).toBe("process-manager")
    expect(byPid.get(7)!.privateBytes).toBe(180)
    expect(byPid.get(7)!.privateWorkingSetBytes).toBeUndefined()
    expect(byPid.get(8)!.role).toBe("pet-host")
    expect(byPid.get(9)!.role).toBe("pet-child")
    expect(byPid.get(10)!.role).toBe("other")
    expect(byPid.get(10)!.privateBytes).toBeUndefined()
    expect(byPid.has(11)).toBe(false)
    expect(JSON.stringify(snapshot)).not.toContain("private ")
  })

  test("shares an in-flight probe, then cools down from completion and also after a failure", async () => {
    const gate = Promise.withResolvers<unknown>()
    let time = 0
    let calls = 0
    const sample = createDesktopSampler({
      ...source,
      elapsed: () => time,
      tree: async () => {
        if (++calls === 1) return gate.promise
        if (calls === 2) throw new Error("sensitive arguments")
        return [row(1, 0)]
      },
    })
    const first = sample("tree")
    time += 20_000
    expect(sample("tree")).toBe(first)
    gate.resolve([row(1, 0)])
    await first
    time += 9999
    expect(sample("tree")).toBe(first)
    time += 1
    await expect(sample("tree")).rejects.toThrow(/^Desktop snapshot unavailable$/)
    await expect(sample("tree")).rejects.toThrow(/^Desktop snapshot unavailable$/)
    expect(calls).toBe(2)
    expect((await sample("electron")).scope).toBe("electron")
    time += 10_000
    expect((await sample("tree")).scope).toBe("tree")
    expect(calls).toBe(3)
  })

  test("rejects unsupported or invalid tree data without pretending it is an Electron snapshot", async () => {
    const local = createDesktopSampler(source)
    expect((await local("electron")).treeAvailable).toBe(false)
    await expect(local("tree")).rejects.toThrow("unavailable")
    for (const raw of [[], [row(2, 0)], [row(1, 0), row(1, 0)], [{ ...row(1, 0), workingSetBytes: -1 }]]) {
      const sample = createDesktopSampler({ ...source, tree: async () => raw })
      await expect(sample("tree")).rejects.toThrow("unavailable")
    }
  })

  test("requires the same initialized local document before and after sampling", async () => {
    const gate = Promise.withResolvers<unknown>()
    let calls = 0
    const sample = createDesktopSampler({
      ...source,
      tree: async () => {
        calls++
        return gate.promise
      },
    })
    let current: { ready: boolean } | undefined
    const read = (mode: unknown) => sampleForWorkbench(mode, () => current, sample)
    await expect(read("tree")).rejects.toThrow()
    current = { ready: false }
    await expect(read("tree")).rejects.toThrow()
    current.ready = true
    await expect(read({ mode: "tree", pid: 42 })).rejects.toThrow()
    expect(calls).toBe(0)
    const pending = read("tree")
    current = { ready: true }
    gate.resolve([row(1, 0)])
    await expect(pending).rejects.toThrow("workbench changed")
    expect((await read("electron")).scope).toBe("electron")
    expect(calls).toBe(1)
  })

  test.if(process.platform === "win32")(
    "real Windows probe excludes its own PowerShell process",
    async () => {
      const rows = (await readWindowsTree()) as Array<{ pid: number; parentPid: number; role: string }>
      expect(rows.some((row) => row.pid === process.pid)).toBe(true)
      expect(rows.some((row) => row.parentPid === process.pid && row.role === "powershell")).toBe(false)
    },
    15_000,
  )
})
