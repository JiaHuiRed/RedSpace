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
