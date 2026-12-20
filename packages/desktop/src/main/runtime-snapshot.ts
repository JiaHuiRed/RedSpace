import type { ProcessMetric } from "electron"
import type { DesktopRuntimeSnapshot } from "../preload/types"

type Scope = DesktopRuntimeSnapshot["scope"]
type Row = DesktopRuntimeSnapshot["processes"][number]
type Sampler = (mode: Scope) => Promise<DesktopRuntimeSnapshot>
type Metric = Pick<ProcessMetric, "pid" | "type" | "name" | "serviceName" | "memory">

type Source = {
  rootPid: number
  serverPid: () => number | undefined
  metrics: () => Metric[]
  tree?: () => Promise<unknown>
  elapsed?: () => number
}

// The document object is replaced on navigation, even if the same WebContents is reused.
export async function sampleForWorkbench(
  mode: unknown,
  current: () => { ready: boolean } | undefined,
  sample: Sampler,
) {
  const owner = current()
  if (!owner?.ready || (mode !== "electron" && mode !== "tree")) throw new Error("Desktop snapshot unavailable")
  const snapshot = await sample(mode)
  if (current() !== owner) throw new Error("Desktop workbench changed")
  return snapshot
}

function electronRole(metric: Metric) {
  if (metric.type === "Tab") return "renderer"
  if (metric.type === "GPU") return "gpu"
  if (metric.type !== "Utility") return "electron"
  if (metric.serviceName === "network.mojom.NetworkService" || metric.name === "Network Service") return "network"
  return "utility"
}

const windowsRoles = new Set([
  "renderer",
  "gpu",
  "network",
  "utility",
  "crash-reporter",
  "electron",
  "pet-host",
  "job-runner",
  "webqa",
  "web-search",
  "local-memory",
  "process-manager",
  "fff-mcp",
  "markitdown-mcp",
  "node",
  "bun",
  "python",
  "rg",
  "git",
  "godot",
  "conhost",
  "cmd",
  "powershell",
  "pwsh",
  "bash",
])

function counter(value: unknown): number {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw new Error("Invalid process counter")
  return n
}

// Never spread process objects from CIM or Electron into the renderer. Match Electron roles by PID,
// but take every byte count in a tree snapshot from the same Windows sample.
function treeRows(raw: unknown, rootPid: number, roles: Map<number, string>) {
  if (!Array.isArray(raw) || raw.length > 4096) throw new Error("Invalid process tree")
  const byParent = new Map<number, Row[]>()
  const rows = new Map<number, Row>()
  for (const item of raw) {
    const pid = counter(item.pid)
    const parentPid = counter(item.parentPid)
    if (!pid || rows.has(pid)) throw new Error("Invalid process identity")
    const row: Row = {
      pid,
      parentPid,
      role: roles.get(pid) ?? (windowsRoles.has(item.role) ? item.role : "other"),
      workingSetBytes: counter(item.workingSetBytes),
      privateWorkingSetBytes: item.privateWorkingSetBytes == null ? undefined : counter(item.privateWorkingSetBytes),
      privateBytes: item.privateBytes == null ? undefined : counter(item.privateBytes),
    }
    rows.set(pid, row)
    const children = byParent.get(parentPid) ?? []
    children.push(row)
    byParent.set(parentPid, children)
  }
  const root = rows.get(rootPid)
  if (!root) throw new Error("Missing process root")
  const result = [root]
  for (const parent of result) {
    for (const child of byParent.get(parent.pid) ?? []) {
      // Each PID has only one parent. A reused PID can point back to the root.
      if (child.pid === rootPid) continue
      if (parent.role === "pet-host" || parent.role === "pet-child") child.role = "pet-child"
      result.push(child)
    }
  }
  return result
}

async function collect(source: Source, scope: Scope): Promise<DesktopRuntimeSnapshot> {
  const raw = scope === "tree" ? await source.tree?.() : undefined
  const metrics = source.metrics()
  const roles = new Map<number, string>(metrics.map((metric) => [metric.pid, electronRole(metric)]))
  roles.set(source.rootPid, "main")
  const server = source.serverPid()
  if (server) roles.set(server, "server")
  const processes =
    scope === "tree"
      ? treeRows(raw, source.rootPid, roles)
      : metrics.map(({ pid, memory }) => ({
          pid,
          role: roles.get(pid)!,
          workingSetBytes: counter(memory.workingSetSize) * 1024,
          privateBytes: memory.privateBytes == null ? undefined : counter(memory.privateBytes) * 1024,
        }))
  return { sampledAt: Date.now(), scope, treeAvailable: !!source.tree, processes }
}

export function createDesktopSampler(source: Source): Sampler {
  const elapsed = source.elapsed ?? (() => performance.now())
  const cache = new Map<Scope, { until: number; result: Promise<DesktopRuntimeSnapshot> }>()
  return (mode) => {
    const recent = cache.get(mode)
    if (recent && elapsed() < recent.until) return recent.result
    // Share both in-flight work and short-lived failures. No polling, resident helper or cleanup timer.
    const entry = {
      until: Infinity,
      result: collect(source, mode)
        .catch(() => {
          // execFile and JSON errors can contain the command or parts of the original output.
          throw new Error("Desktop snapshot unavailable")
        })
        .finally(() => {
          entry.until = elapsed() + (mode === "tree" ? 10_000 : 1_000)
        }),
    }
    cache.set(mode, entry)
    return entry.result
  }
}
