import { mkdir, symlink } from "fs/promises"
import path from "path"
import { pathToFileURL } from "url"

export async function markPluginDependenciesReady(dir: string) {
  await mkdir(path.join(dir, "node_modules"), { recursive: true })
  await Bun.write(
    path.join(dir, "package-lock.json"),
    JSON.stringify({ packages: { "": { dependencies: { "@redcode-ai/plugin": "0.0.0" } } } }),
  )
}

export async function writePluginPackage(
  dir: string,
  manifest: Record<string, unknown>,
  files: Record<string, string>,
) {
  await Bun.write(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: "acme-plugin",
      version: "1.0.0",
      type: "module",
      ...manifest,
    }),
  )
  for (const [name, source] of Object.entries(files)) await Bun.write(path.join(dir, name), source)
}

export async function writeEscapingPlugin(dir: string, kind: "server" | "tui", source: string) {
  const outside = path.join(dir, "..", "outside")
  await writePluginPackage(dir, { exports: { ["./" + kind]: "./escape/" + kind + ".js" } }, {})
  await Bun.write(path.join(outside, kind + ".js"), source)
  await symlink(outside, path.join(dir, "escape"), process.platform === "win32" ? "junction" : "dir")
}

export async function writePlugin(dir: string, name: string, source: string | Uint8Array) {
  const file = path.join(dir, name)
  await Bun.write(file, source)
  return pathToFileURL(file).href
}
