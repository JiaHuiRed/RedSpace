import { Glob } from "@redcode-ai/core/util/glob"
import { Global } from "@redcode-ai/core/global"
import { createHash } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import { Schema } from "effect"
import { pathToFileURL } from "url"
import { isPathPluginSpec, parsePluginSpecifier, resolvePathPluginTarget } from "@/plugin/shared"
import path from "path"

export const Options = Schema.Record(Schema.String, Schema.Unknown)
export type Options = Schema.Schema.Type<typeof Options>

// Spec is the user-config value: either just a plugin identifier, or the identifier plus inline options.
// It answers "what should we load?" but says nothing about where that value came from.
export const Spec = Schema.Union([Schema.String, Schema.mutable(Schema.Tuple([Schema.String, Options]))])
export type Spec = Schema.Schema.Type<typeof Spec>

export type Scope = "global" | "local"

// Origin keeps the original config provenance attached to a spec.
// After multiple config files are merged, callers still need to know which file declared the plugin
// and whether it should behave like a global or project-local plugin.
export type Origin = {
  spec: Spec
  source: string
  scope: Scope
}

// Old installations still share this directory. Ignore only unchanged,
// auto-discovered copies; never disable a user extension by name alone.
const legacy = new Map([
  ["ecc-shell-stub.js", ["cf1a3311dcc76ed2c746e62fbf315b5878189c197a50fcb573696d5ab8267a4c"]],
  ["snip.js", ["3d6a16243266636988fdb8486ba7cc6010c808beddba5defe7024b7fac295989"]],
  ["redline-guard.js", ["5e191005f088a1c99fd0e3baf43ea839fc87c1f808aa334e80e8ec37d07b310e"]],
  ["memory-recall.js", ["e98026cc5c8cf499f21e2370a55c9be5021af1c647851970f87b6b6404a4cdce"]],
  ["token-compressor.js", [
    "0406add2edec2255eac292cb7f397a20d0f80e9b31eb46aef77d7ef77b85599e",
    "4386ccc8f81cbec072aa58d6cd116648ca4a5ed86ee5ae253ff43adc75abf5ea",
  ]],
])

async function superseded(file: string) {
  const hashes = legacy.get(path.basename(file))
  if (!hashes) return false
  const info = await stat(file).catch(() => undefined)
  if (!info?.isFile() || info.size > 32 * 1024) return false
  const text = await readFile(file, "utf8").catch(() => undefined)
  return !!text && hashes.includes(createHash("sha256").update(text.replaceAll("\r\n", "\n")).digest("hex"))
}

export async function load(dir: string) {
  const plugins: Spec[] = []

  for (const item of await Glob.scan("{plugin,plugins}/*.{ts,js}", {
    cwd: dir,
    absolute: true,
    dot: true,
    symlink: true,
  })) {
    if (dir === Global.Path.config && (await superseded(item))) continue
    plugins.push(pathToFileURL(item).href)
  }
  return plugins
}

export function pluginSpecifier(plugin: Spec): string {
  return Array.isArray(plugin) ? plugin[0] : plugin
}

export function pluginOptions(plugin: Spec): Options | undefined {
  return Array.isArray(plugin) ? plugin[1] : undefined
}

// Path-like specs are resolved relative to the config file that declared them so merges later on do not
// accidentally reinterpret `./plugin.ts` relative to some other directory.
export async function resolvePluginSpec(plugin: Spec, configFilepath: string): Promise<Spec> {
  const spec = pluginSpecifier(plugin)
  if (!isPathPluginSpec(spec)) return plugin

  const base = path.dirname(configFilepath)
  const file = (() => {
    if (spec.startsWith("file://")) return spec
    if (path.isAbsolute(spec) || /^[A-Za-z]:[\\/]/.test(spec)) return pathToFileURL(spec).href
    return pathToFileURL(path.resolve(base, spec)).href
  })()

  const resolved = await resolvePathPluginTarget(file).catch(() => file)

  if (Array.isArray(plugin)) return [resolved, plugin[1]]
  return resolved
}

// Dedupe on the load identity (package name for npm specs, exact file URL for local specs), but keep the
// full Origin so downstream code still knows which config file won and where follow-up writes should go.
export function deduplicatePluginOrigins(plugins: Origin[]): Origin[] {
  const seen = new Set<string>()
  const list: Origin[] = []

  for (const plugin of plugins.toReversed()) {
    const spec = pluginSpecifier(plugin.spec)
    const name = spec.startsWith("file://") ? spec : parsePluginSpecifier(spec).pkg
    if (seen.has(name)) continue
    seen.add(name)
    list.push(plugin)
  }

  return list.toReversed()
}

export * as ConfigPlugin from "./plugin"
