import { Schema } from "effect"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { ConfigPlugin } from "@/config/plugin"
import type { PluginLoader } from "./loader"

export const PluginStatus = Schema.Struct({
  name: Schema.String,
  scope: Schema.Literals(["global", "local"]),
  source: Schema.optional(Schema.String),
  target: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
  status: Schema.Literals(["active", "failed", "disabled", "timed-out"]),
  loadMs: Schema.Number,
}).annotate({ identifier: "PluginStatus" })

export type PluginStatus = { -readonly [K in keyof typeof PluginStatus.Type]: (typeof PluginStatus.Type)[K] }

function local(value: string) {
  if (path.isAbsolute(value)) return value.split(/[?#]/, 1)[0]
  if (!value.startsWith("file:")) return
  try {
    return fileURLToPath(value)
  } catch {
    return
  }
}

// The configured spec can include options, a private registry or a signed
// URL. Expose local locations and package identifiers only.
export function describePlugin(origin: ConfigPlugin.Origin, loaded?: PluginLoader.Loaded): PluginStatus {
  const spec = typeof origin.spec === "string" ? origin.spec : origin.spec[0]
  const file = local(spec)
  const name = file ? path.basename(file) :
    spec.match(/^((?:@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_.-]+)(?:@[^:/?#]+)?$/)?.[1] ?? "plugin"
  const version = loaded?.pkg?.json.version
  return {
    name, scope: origin.scope, status: "failed", loadMs: 0,
    ...(local(origin.source) && { source: local(origin.source) }),
    ...(loaded && { target: local(loaded.target) }),
    ...(typeof version === "string" && /^[\w.+-]{1,64}$/.test(version) && { version }),
  }
}
