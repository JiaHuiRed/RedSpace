import { jsonSchema, tool, type Tool } from "ai"
import type { McpCatalog } from "@/tool/mcp-catalog"

type Invocation = { name: string; arguments: Record<string, unknown> }
type Directory = { catalog: McpCatalog; targets: Map<string, Tool> }

// Request-local. The prompt pin stores only the public JSON schema, never a dispatch handle.
const directories = new WeakMap<Tool, Directory>()

export function directoryFor(bridge?: Tool) {
  return bridge && directories.get(bridge)
}

function parse(input: unknown, directory: Directory) {
  if (!input || typeof input !== "object") return
  const args = input as Partial<Invocation>
  if (typeof args.name !== "string" || !directory.targets.has(args.name) || !directory.catalog.activated.has(args.name)) return
  if (!args.arguments || typeof args.arguments !== "object" || Array.isArray(args.arguments)) return
  return args as Invocation
}

export function invocation(bridge: Tool | undefined, input: unknown) {
  const directory = directoryFor(bridge)
  return directory && parse(input, directory)
}

// Capture the original executors before session wrapping. Each call enters the
// batch and the failure budget once, then uses the target's hooks and permissions.
export function install(tools: Record<string, Tool>, catalog: McpCatalog) {
  const targets = new Map<string, Tool>()
  for (const id of catalog.deferred) {
    if (tools[id]?.execute && catalog.allowed(id)) targets.set(id, tools[id])
  }
  if (!targets.size || !tools.search_tools) return
  const directory = { targets, catalog }
  tools.call_tool = tool({
    description: 'Call a tool loaded by search_tools. Pass its exact name and arguments object.',
    inputSchema: jsonSchema<Invocation>({
      type: "object",
      properties: {
        name: { type: "string" },
        arguments: { type: "object", additionalProperties: true },
      },
      required: ["name", "arguments"],
      additionalProperties: false,
    }),
    strict: false,
    execute: async (input, options) => {
      const call = parse(input, directory)
      if (!call) throw new Error('Load the exact ID with search_tools({"enable":"id"}), then pass name and arguments.')
      const execute = targets.get(call.name)!.execute!
      return await execute(call.arguments, options)
    },
  })
  // Keep the original callbacks for the bridge and the wrapped versions for
  // providers which can advertise deferred functions directly.
  return {
    resolve: (input: unknown) => parse(input, directory),
    finish() {
      const wrapped = new Map<string, Tool>()
      for (const id of targets.keys()) {
        wrapped.set(id, tools[id])
        delete tools[id]
      }
      directories.set(tools.call_tool, { targets: wrapped, catalog })
    },
  }
}

export * as ToolDiscovery from "./tool-discovery"
