export type SoulChoice = {
  id: string
  selector: boolean
}

// 261008 Red 旧 /tui-persona、/gui-persona 已下线（seed 与 home 的命令文件同撤），不再解析别名。
export function parseSoulChoice(input: string): SoulChoice | undefined {
  const match = input.trim().match(/^\/soul(?:\s+(.+))?$/)
  if (!match) return
  const id = match[1]?.trim() ?? ""
  return { id, selector: id.length === 0 }
}

// Prefer the last selection in this directory. The pre-workspace preference
// remains a fallback for first visits and clients without a selected directory.
export function soulPreference(
  kv: { get(key: string): unknown; set(key: string, id: string): void },
  directory: string,
  server = "",
) {
  const legacy = "tui.lastSoul"
  const key = directory ? legacy + ":" + JSON.stringify([server, directory]) : legacy
  return {
    saved() {
      const id = kv.get(key) ?? kv.get(legacy)
      return typeof id === "string" ? id : undefined
    },
    remember(id: string) {
      if (kv.get(key) !== id) kv.set(key, id)
    },
  }
}

export function resolveNewSessionSoul(saved: string | undefined, clientDefault?: string) {
  return saved || clientDefault
}

export function unknownSoulMessage(id: string, available: string[]) {
  return `Unknown Soul: ${id}. Available: ${available.join(", ") || "(none)"}`
}
