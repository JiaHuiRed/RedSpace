import { createHash } from "node:crypto"
import { statSync } from "node:fs"
import path from "node:path"
import { Global } from "@redcode-ai/core/global"
import type { ConfigMCP } from "../config/mcp"

// The same name can refer to different programs in two open projects. Only identical
// launches may share a local catalog. Never include arguments or environment values
// in the file name or the serialized catalog.
export function localCatalog(name: string, cfg: ConfigMCP.Local, cwd: string) {
  const env = Object.keys(cfg.environment ?? {}).sort().map(key => [key, cfg.environment?.[key]])
  const key = createHash("sha256").update(JSON.stringify([name, cfg.command, cwd, env])).digest("hex")
  const file = path.join(Global.Path.cache, "mcp-tools", "local", key + ".json")
  // The bundled Node/Bun servers run a script directly. Re-probe after updates
  // without accumulating another cache file every time the script changes.
  const script = cfg.command[1]
  if (!script || !/\.[cm]?[jt]s$/i.test(script) || script.startsWith("-")) return { file }
  try {
    const info = statSync(path.resolve(cwd, script))
    return { file, revision: `${info.size}:${info.mtimeMs}` }
  } catch {
    return { file, revision: "missing" }
  }
}

// The remote config has no authenticated account identifier. Never reuse
// another principal's tool schemas or server instructions while offline.
export function remoteCatalog(name: string, cfg: ConfigMCP.Remote, directory: string) {
  if (cfg.oauth !== false || Object.keys(cfg.headers ?? {}).length) return
  const url = URL.parse(cfg.url)
  if (!url || !["http:", "https:"].includes(url.protocol) || url.search || url.username || url.password) return
  const identity = JSON.stringify([name, url.href, path.resolve(directory), cfg.tools ?? null])
  const key = createHash("sha256").update(identity).digest("hex")
  return { file: path.join(Global.Path.cache, "mcp-tools", "remote", key + ".json"), revision: "anonymous-v1" }
}
