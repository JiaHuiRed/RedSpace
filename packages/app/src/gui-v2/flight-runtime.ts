// Only the trusted desktop workbench can provide this snapshot. Never include commands or paths.
export type DesktopRuntimeSnapshot = {
  sampledAt: number
  scope: "electron" | "tree"
  treeAvailable: boolean
  processes: Array<{
    pid: number
    parentPid?: number
    role: string
    workingSetBytes: number
    privateWorkingSetBytes?: number
    privateBytes?: number
  }>
}

export type DesktopSampler = (mode: DesktopRuntimeSnapshot["scope"]) => Promise<DesktopRuntimeSnapshot>

type Row = DesktopRuntimeSnapshot["processes"][number]
type Field = "workingSetBytes" | "privateWorkingSetBytes" | "privateBytes"

function total(rows: Row[], field: Field) {
  let sum = 0
  for (const row of rows) {
    const value = row[field]
    // Counters for a just-started Windows process may not be available yet.
    if (value === undefined) return
    sum += value
  }
  return sum
}

export function summarizeDesktop(snapshot: DesktopRuntimeSnapshot) {
  const rows = snapshot.processes
  const byRole = new Map<string, Row[]>()
  for (const row of rows) {
    const group = byRole.get(row.role)
    if (group) group.push(row)
    else byRole.set(row.role, [row])
  }
  const privateWS = total(rows, "privateWorkingSetBytes")
  const field: Field = privateWS === undefined ? "workingSetBytes" : "privateWorkingSetBytes"
  const groups = Array.from(byRole, ([role, items]) => ({
    role,
    items,
    bytes: total(items, field)!,
  })).sort((a, b) => b.bytes - a.bytes)
  return {
    count: rows.length,
    privateWS,
    committed: total(rows, "privateBytes"),
    bytes: total(rows, field)!,
    field,
    groups,
  }
}
