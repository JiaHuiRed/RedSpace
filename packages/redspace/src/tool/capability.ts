export type ChildCapability = "read" | "search" | "write" | "shell" | "task" | "commit" | "push"
export type ChildProfile = "explore" | "execute"

const profileCapabilities: Record<ChildProfile, ReadonlySet<ChildCapability>> = {
  // shell 让 explore 能调用 bash，具体命令由 permission 白名单判定。
  explore: new Set(["read", "search", "shell"]),
  execute: new Set(["read", "search", "write", "shell"]),
}

export function profileCapabilitySet(profile: ChildProfile): ReadonlySet<ChildCapability> {
  return profileCapabilities[profile]
}

function capabilityForTool(tool: string): ChildCapability | undefined {
  // 261010 Red 管理自己的会话投影不授予仓库写权限。
  if (["read", "context_read", "compress", "context_restore"].includes(tool)) return "read"
  if (
    [
      "grep",
      "glob",
      "list",
      "webfetch",
      "websearch",
      "context_search",
      "code_context",
      "code_symbol",
      "code_refs",
    ].includes(tool) ||
    tool.startsWith("jcodemunch_") ||
    tool.startsWith("typegraph_") ||
    tool.startsWith("indexgraph_") ||
    tool.startsWith("web-search_")
  )
    return "search"
  if (["edit", "write", "apply_patch", "image"].includes(tool)) return "write"
  if (tool === "bash") return "shell"
  if (tool === "task") return "task"
  if (tool === "commit") return "commit"
  if (tool === "push") return "push"
  return undefined
}

export function capabilityDeniedForSet(capabilities: ReadonlySet<ChildCapability>, tool: string): string | undefined {
  const capability = capabilityForTool(tool)
  if (capability && capabilities.has(capability)) return undefined
  return `Tool "${tool}" is not available to the child capability set.`
}
