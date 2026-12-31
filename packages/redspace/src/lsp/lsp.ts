import { BusEvent } from "@/bus/bus-event"
import { Bus } from "@/bus"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { profileDirectory } from "@redcode-ai/core/profile"
import * as Log from "@redcode-ai/core/util/log"
import * as LSPClient from "./client"
import path from "path"
import { pathToFileURL, fileURLToPath } from "url"
import * as LSPServer from "./server"
import { Config } from "@/config/config"
import { Process } from "@/util/process"
import { editorReferences, godotRoot, requestReferences, requestSymbolData, type ReferenceInput } from "./references"
import { spawn as lspspawn } from "./launch"
import { isDeepStrictEqual } from "node:util"
import { Cause, Clock, Duration, Effect, Layer, Context, Option, RcMap, Schema, ScopedCache } from "effect"
import { EffectBridge } from "@/effect/bridge"
import { InstanceState } from "@/effect/instance-state"
import { containsPath, type InstanceContext } from "@/project/instance-context"
import { NonNegativeInt } from "@redcode-ai/core/schema"
import { RuntimeFlags } from "@/effect/runtime-flags"

const log = Log.create({ service: "lsp" })

// A profile lockfile makes disposable probes look like a separate project.
// Skip only managed scratch files, not plugins or the project's own temp/ tree.
function acceptsFile(file: string, ctx: InstanceContext) {
  if (!containsPath(file, ctx)) return false
  const scratch = path.join(profileDirectory(), "temp")
  if (AppFileSystem.contains(path.join(ctx.directory, scratch), file)) return false
  if (ctx.worktree === "/" || ctx.worktree === ctx.directory) return true
  return !AppFileSystem.contains(path.join(ctx.worktree, scratch), file)
}

export const Event = {
  Updated: BusEvent.define("lsp.updated", Schema.Struct({})),
}

const Position = Schema.Struct({
  line: NonNegativeInt,
  character: NonNegativeInt,
})

export const Range = Schema.Struct({
  start: Position,
  end: Position,
}).annotate({ identifier: "Range" })
export type Range = typeof Range.Type

export const Symbol = Schema.Struct({
  name: Schema.String,
  kind: NonNegativeInt,
  location: Schema.Struct({
    uri: Schema.String,
    range: Range,
  }),
}).annotate({ identifier: "Symbol" })
export type Symbol = typeof Symbol.Type

export const DocumentSymbol = Schema.Struct({
  name: Schema.String,
  detail: Schema.optional(Schema.String),
  kind: NonNegativeInt,
  range: Range,
  selectionRange: Range,
}).annotate({ identifier: "DocumentSymbol" })
export type DocumentSymbol = typeof DocumentSymbol.Type

export const Status = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  root: Schema.String,
  status: Schema.Literals(["connected", "error"]),
}).annotate({ identifier: "LSPStatus" })
export type Status = typeof Status.Type

enum SymbolKind {
  File = 1,
  Module = 2,
  Namespace = 3,
  Package = 4,
  Class = 5,
  Method = 6,
  Property = 7,
  Field = 8,
  Constructor = 9,
  Enum = 10,
  Interface = 11,
  Function = 12,
  Variable = 13,
  Constant = 14,
  String = 15,
  Number = 16,
  Boolean = 17,
  Array = 18,
  Object = 19,
  Key = 20,
  Null = 21,
  EnumMember = 22,
  Struct = 23,
  Event = 24,
  Operator = 25,
  TypeParameter = 26,
}

const kinds = [
  SymbolKind.Class,
  SymbolKind.Function,
  SymbolKind.Method,
  SymbolKind.Interface,
  SymbolKind.Variable,
  SymbolKind.Constant,
  SymbolKind.Struct,
  SymbolKind.Enum,
]

const filterExperimentalServers = (servers: Record<string, LSPServer.Info>, flags: RuntimeFlags.Info) => {
  if (flags.experimentalLspTy) {
    if (servers["pyright"]) {
      log.info("LSP server pyright is disabled because REDCODE_EXPERIMENTAL_LSP_TY is enabled")
      delete servers["pyright"]
    }
  } else {
    if (servers["ty"]) {
      delete servers["ty"]
    }
  }
}

type LocInput = { file: string; line: number; character: number }
type ServerKey = { root: string; id: string; version: number }
type TouchMode = "document" | "full" | "first-open" | "sync"

interface State {
  godot: boolean
  disposed: boolean
  starting: number
  pool: RcMap.RcMap<ServerKey, LSPClient.Info | undefined>
  clients: Map<ServerKey, LSPClient.Info>
  servers: Record<string, LSPServer.Info & { entry: unknown; version: number; retry: Map<string, number> }>
}

export interface Interface {
  readonly runtimeStats: Effect.Effect<{ connected: number; starting: number; broken: number }>
  readonly init: () => Effect.Effect<void>
  readonly status: () => Effect.Effect<Status[]>
  readonly hasClients: (file: string, purpose?: "references") => Effect.Effect<boolean>
  readonly touchFile: (input: string, mode?: TouchMode) => Effect.Effect<void>
  readonly diagnostics: () => Effect.Effect<Record<string, LSPClient.Diagnostic[]>>
  readonly hover: (input: LocInput) => Effect.Effect<any>
  readonly definition: (input: LocInput) => Effect.Effect<any[]>
  readonly references: (input: ReferenceInput) => Effect.Effect<any[]>
  readonly implementation: (input: LocInput) => Effect.Effect<any[]>
  readonly documentSymbol: (uri: string) => Effect.Effect<(DocumentSymbol | Symbol)[]>
  readonly workspaceSymbol: (query: string) => Effect.Effect<Symbol[]>
  readonly prepareCallHierarchy: (input: LocInput) => Effect.Effect<any[]>
  readonly incomingCalls: (input: LocInput) => Effect.Effect<any[]>
  readonly outgoingCalls: (input: LocInput) => Effect.Effect<any[]>
  readonly rename: (input: LocInput, newName: string) => Effect.Effect<any>
  readonly codeAction: (input: LocInput) => Effect.Effect<any[]>
  readonly completion: (input: LocInput) => Effect.Effect<any[]>
}

export class Service extends Context.Service<Service, Interface>()("@redcode/LSP") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const flags = yield* RuntimeFlags.Service

    const state = yield* InstanceState.make<State>(
      Effect.fn("LSP.state")(function* (ctx) {
        let version = 0
        const clock = yield* Clock.Clock
        const configure = (lsp: Config.Info["lsp"], previous?: State) => {
          const servers: Record<string, LSPServer.Info> = {}

          if (!lsp) {
            log.info("all LSPs are disabled")
          } else {
            for (const server of Object.values(LSPServer)) {
              servers[server.id] = server
            }

            filterExperimentalServers(servers, flags)

            if (lsp !== true) {
              for (const [name, item] of Object.entries(lsp)) {
                const existing = servers[name]
                if (item.disabled) {
                  log.info(`LSP server ${name} is disabled`)
                  delete servers[name]
                  continue
                }
                servers[name] = {
                  ...existing,
                  id: name,
                  root: existing?.root ?? (async (_file, ctx) => ctx.directory),
                  extensions: item.extensions ?? existing?.extensions ?? [],
                  spawn: async (root) => ({
                    process: lspspawn(item.command[0], item.command.slice(1), {
                      cwd: root,
                      env: { ...process.env, ...item.env },
                    }),
                    initialization: item.initialization,
                  }),
                }
              }
            }

            log.info("enabled LSP servers", {
              serverIds: Object.values(servers)
                .map((server) => server.id)
                .join(", "),
            })
          }

          const active: State["servers"] = {}
          for (const [id, server] of Object.entries(servers)) {
            const entry = lsp && lsp !== true ? lsp[id] : undefined
            const old = previous?.servers[id]
            active[id] = old && isDeepStrictEqual(old.entry, entry)
              ? old
              : { ...server, entry, version: ++version, retry: new Map() }
          }
          const godot = !!lsp && (lsp === true || !lsp.gdscript) &&
            !Object.values(servers).some((server) => server.extensions.includes(".gd"))
          return { servers: active, godot }
        }

        const bridge = yield* EffectBridge.make()
        const s: State = {
          ...configure((yield* config.get()).lsp),
          disposed: false,
          starting: 0,
          clients: new Map(),
          pool: yield* RcMap.make({
            // Each request borrows its own root's process. Status and cached diagnostics
            // are observations, not leases. Other servers retain their instance lifetime.
            idleTimeToLive: (key: ServerKey) => key.id === "typescript" ? Duration.minutes(2) : Duration.infinity,
            lookup: (key) => launch(key),
          }),
        }

        const launch = Effect.fnUntraced(function* (key: ServerKey) {
          const { root, id } = key
          const server = s.servers[id]
          if (server?.version !== key.version) return
          let handle: LSPServer.Handle | undefined
          let client: LSPClient.Info | undefined
          yield* Effect.addFinalizer(() =>
            Effect.promise(async () => {
              if (client) {
                const visible = s.clients.delete(key)
                await client.shutdown()
                if (visible && !s.disposed) await Bus.publish(ctx, Event.Updated, {})
              } else if (handle) {
                await Process.stop(handle.process)
              }
            }),
          )

          s.starting++
          return yield* Effect.promise(async (signal) => {
            // Missing executables may take longer to install than a transient spawn or handshake failure.
            let retryMs = 120_000
            handle = await server.spawn(root, ctx, flags).catch((error) => {
              retryMs = 30_000
              log.error(`Failed to spawn LSP server ${id}`, { error })
              return undefined
            })
            if (!handle) {
              server.retry.set(root, clock.currentTimeMillisUnsafe() + retryMs)
              return
            }
            // The instance can close while an executable is still being resolved.
            if (signal.aborted || s.disposed || s.servers[id] !== server) {
              await Process.stop(handle.process)
              handle = undefined
              return
            }
            log.info("spawned lsp server", { serverID: id, root })

            client = await LSPClient.create({ serverID: id, server: handle, root, directory: ctx.directory, instance: ctx })
              .catch((error) => {
                if (!signal.aborted) log.error(`Failed to initialize LSP client ${id}`, { error })
                return undefined
              })
            if (signal.aborted || s.disposed || s.servers[id] !== server) return
            if (!client) {
              server.retry.set(root, clock.currentTimeMillisUnsafe() + 30_000)
              await Process.stop(handle.process)
              handle = undefined
              return
            }

            s.clients.set(key, client)
            client.connection.onDispose(() => {
              // Only the exact entry that owned this connection can evict it. A late
              // close after idle teardown must not invalidate the replacement.
              if (!s.clients.delete(key) || s.disposed) return
              bridge.fork(RcMap.invalidate(s.pool, key))
              void Bus.publish(ctx, Event.Updated, {})
            })
            await Bus.publish(ctx, Event.Updated, {})
            return client
          }).pipe(Effect.ensuring(Effect.sync(() => { s.starting-- })))
        })

        yield* Config.onDirectoryChange(config, ["lsp", "plugin"], Effect.gen(function* () {
          const next = configure((yield* config.get()).lsp, s)
          if (s.disposed) return
          Object.assign(s, next)
          // Hide retired clients immediately. RcMap releases them once existing RPCs finish.
          let changed = false
          for (const key of [...(yield* RcMap.keys(s.pool))]) {
            if (s.servers[key.id]?.version === key.version) continue
            if (s.clients.delete(key)) changed = true
            yield* RcMap.invalidate(s.pool, key)
          }
          if (changed) yield* Effect.promise(() => Bus.publish(ctx, Event.Updated, {}))
        }))
        yield* Effect.addFinalizer(() => Effect.sync(() => { s.disposed = true }))
        return s
      }),
      // Bound the number of cached workspaces as well as idle TypeScript processes.
      10,
    )

    const run = Effect.fnUntraced(function* <T>(
      file: string | undefined,
      fn: (client: LSPClient.Info, signal: AbortSignal) => Promise<T>,
      syncOnly = false,
    ) {
      const ctx = yield* InstanceState.context
      if (file !== undefined && !acceptsFile(file, ctx)) return []
      const s = yield* InstanceState.get(state)
      const keys: ServerKey[] = []

      if (file === undefined) {
        keys.push(...s.clients.keys())
      } else {
        const extension = path.parse(file).ext || file
        for (const server of Object.values(s.servers)) {
          if (s.disposed) return []
          if (server.extensions.length && !server.extensions.includes(extension)) continue
          const root = yield* Effect.promise(() => server.root(file, ctx))
          if (!root || s.servers[server.id] !== server) continue
          const key = { root, id: server.id, version: server.version }
          const retryAt = server.retry.get(root)
          if (retryAt !== undefined) {
            if (syncOnly || (yield* Clock.currentTimeMillis) < retryAt) continue
            // Drop the cached failed lookup once. Concurrent callers share the next launch.
            server.retry.delete(root)
            yield* RcMap.invalidate(s.pool, key)
          }
          keys.push(key)
        }
      }

      const clients: LSPClient.Info[] = []
      for (const key of keys) {
        if (s.disposed) return []
        if (s.servers[key.id]?.version !== key.version) continue
        const borrow = syncOnly || file === undefined
          ? RcMap.getOption(s.pool, key).pipe(Effect.map(Option.getOrUndefined))
          : RcMap.get(s.pool, key)
        const client = yield* borrow.pipe(
          Effect.catchCauseIf((cause) => s.disposed && Cause.hasInterruptsOnly(cause), () => Effect.succeed(undefined)),
        )
        if (client) clients.push(client)
      }
      if (s.disposed) return []
      return yield* Effect.promise((signal) => Promise.all(clients.map((client) => fn(client, signal))))
    }, Effect.scoped)

    const runtimeStats = Effect.gen(function* () {
      const stats = { connected: 0, starting: 0, broken: 0 }
      for (const s of yield* ScopedCache.values(state.cache)) {
        if (s.disposed) continue
        stats.connected += s.clients.size
        stats.starting += s.starting
        for (const server of Object.values(s.servers)) stats.broken += server.retry.size
      }
      return stats
    })

    const init = Effect.fn("LSP.init")(function* () {
      yield* InstanceState.get(state)
    })

    const status = Effect.fn("LSP.status")(function* () {
      const ctx = yield* InstanceState.context
      const s = yield* InstanceState.get(state)
      const result: Status[] = []
      for (const client of s.clients.values()) {
        result.push({
          id: client.serverID,
          name: client.serverID,
          root: path.relative(ctx.directory, client.root),
          status: "connected",
        })
      }
      return result
    })

    const hasClients = Effect.fn("LSP.hasClients")(function* (file: string, purpose?: "references") {
      const ctx = yield* InstanceState.context
      if (!acceptsFile(file, ctx)) return false
      const s = yield* InstanceState.get(state)
      const now = yield* Clock.currentTimeMillis
      return yield* Effect.promise(async () => {
        const extension = path.parse(file).ext || file
        for (const server of Object.values(s.servers)) {
          if (server.extensions.length && !server.extensions.includes(extension)) continue
          const root = await server.root(file, ctx)
          if (!root) continue
          if (s.servers[server.id] !== server || (server.retry.get(root) ?? 0) > now) continue
          return true
        }
        return purpose === "references" && extension === ".gd" && s.godot && !!(await godotRoot(file, ctx.directory))
      })
    })

    const touchFile = Effect.fn("LSP.touchFile")(function* (input: string, mode?: TouchMode) {
      log.info("touching file", { file: input })
      const touch = async (client: LSPClient.Info) => {
        const after = Date.now()
        const version = await client.notify.open({ path: input })
        if (!mode || mode === "sync" || (mode === "first-open" && version !== 0)) return
        await client.waitForDiagnostics({ path: input, version, mode: mode === "first-open" ? "document" : mode, after })
      }
      yield* run(
        input,
        (client) => touch(client).catch((err) => log.error("failed to touch file", { err, file: input })),
        mode === "sync",
      )
    })

    const diagnostics = Effect.fn("LSP.diagnostics")(function* () {
      const results: Record<string, LSPClient.Diagnostic[]> = {}
      const s = yield* InstanceState.get(state)
      for (const client of s.clients.values()) {
        for (const [p, diags] of client.diagnostics) {
          const arr = results[p] || []
          arr.push(...diags)
          results[p] = arr
        }
      }
      return results
    })

    const hover = Effect.fn("LSP.hover")(function* (input: LocInput) {
      return yield* run(input.file, (client) =>
        client.connection
          .sendRequest("textDocument/hover", {
            textDocument: { uri: pathToFileURL(input.file).href },
            position: { line: input.line, character: input.character },
          })
          .catch(() => null),
      )
    })

    const definition = Effect.fn("LSP.definition")(function* (input: LocInput) {
      const results = yield* run(input.file, (client) =>
        client.connection
          .sendRequest("textDocument/definition", {
            textDocument: { uri: pathToFileURL(input.file).href },
            position: { line: input.line, character: input.character },
          })
          .catch(() => null),
      )
      return results.flat().filter(Boolean)
    })

    const references = Effect.fn("LSP.references")(function* (input: ReferenceInput) {
      if (input.file.endsWith(".gd") && (yield* InstanceState.get(state)).godot) {
        const ctx = yield* InstanceState.context
        if (!acceptsFile(input.file, ctx)) return []
        const root = yield* Effect.promise(() => godotRoot(input.file, ctx.directory))
        if (root)
          return yield* Effect.promise((signal) =>
            editorReferences(root, flags.gdscriptLspPort, {
              ...input,
              signal: input.signal ? AbortSignal.any([signal, input.signal]) : signal,
            }),
          )
      }
      const results = yield* run(input.file, (client, signal) =>
        requestReferences(client.connection, {
          ...input, signal: input.signal ? AbortSignal.any([input.signal, signal]) : signal,
        }).catch(() => []),
      )
      return results.flat().filter(Boolean)
    })

    const implementation = Effect.fn("LSP.implementation")(function* (input: LocInput) {
      const results = yield* run(input.file, (client, signal) =>
        requestSymbolData(client.connection, "textDocument/implementation", {
          textDocument: { uri: pathToFileURL(input.file).href },
          position: { line: input.line, character: input.character },
        }, signal).catch(() => null),
      )
      return results.flat().filter(Boolean)
    })

    const documentSymbol = Effect.fn("LSP.documentSymbol")(function* (uri: string) {
      const file = fileURLToPath(uri)
      const results = yield* run(file, (client, signal) =>
        requestSymbolData(client.connection, "textDocument/documentSymbol", { textDocument: { uri } }, signal).catch(() => []),
      )
      return (results.flat() as (DocumentSymbol | Symbol)[]).filter(Boolean)
    })

    const workspaceSymbol = Effect.fn("LSP.workspaceSymbol")(function* (query: string) {
      const results = yield* run(undefined, (client, signal) =>
        requestSymbolData<Symbol[]>(client.connection, "workspace/symbol", { query }, signal)
          .then((result) => result.filter((x) => kinds.includes(x.kind)).slice(0, 10))
          .catch(() => [] as Symbol[]),
      )
      return results.flat()
    })

    const prepareCallHierarchy = Effect.fn("LSP.prepareCallHierarchy")(function* (input: LocInput) {
      const results = yield* run(input.file, (client) =>
        client.connection
          .sendRequest("textDocument/prepareCallHierarchy", {
            textDocument: { uri: pathToFileURL(input.file).href },
            position: { line: input.line, character: input.character },
          })
          .catch(() => []),
      )
      return results.flat().filter(Boolean)
    })

    const callHierarchyRequest = Effect.fnUntraced(function* (
      input: LocInput,
      direction: "callHierarchy/incomingCalls" | "callHierarchy/outgoingCalls",
    ) {
      const results = yield* run(input.file, async (client, signal) => {
        const items = await requestSymbolData<unknown[] | null>(client.connection, "textDocument/prepareCallHierarchy", {
          textDocument: { uri: pathToFileURL(input.file).href },
          position: { line: input.line, character: input.character },
        }, signal).catch(() => [])
        if (!items?.length) return []
        return requestSymbolData(client.connection, direction, { item: items[0] }, signal).catch(() => [])
      })
      return results.flat().filter(Boolean)
    })

    const incomingCalls = Effect.fn("LSP.incomingCalls")(function* (input: LocInput) {
      return yield* callHierarchyRequest(input, "callHierarchy/incomingCalls")
    })

    const outgoingCalls = Effect.fn("LSP.outgoingCalls")(function* (input: LocInput) {
      return yield* callHierarchyRequest(input, "callHierarchy/outgoingCalls")
    })

    const rename = Effect.fn("LSP.rename")(function* (input: LocInput, newName: string) {
      return yield* run(input.file, (client) =>
        client.connection
          .sendRequest("textDocument/rename", {
            textDocument: { uri: pathToFileURL(input.file).href },
            position: { line: input.line, character: input.character },
            newName,
          })
          .catch(() => null),
      )
    })

    const codeAction = Effect.fn("LSP.codeAction")(function* (input: LocInput) {
      const results = yield* run(input.file, (client) =>
        client.connection
          .sendRequest("textDocument/codeAction", {
            textDocument: { uri: pathToFileURL(input.file).href },
            range: {
              start: { line: input.line, character: input.character },
              end: { line: input.line, character: input.character + 1 },
            },
            context: { diagnostics: [] },
          })
          .catch(() => []),
      )
      return results.flat().filter(Boolean)
    })

    const completion = Effect.fn("LSP.completion")(function* (input: LocInput) {
      const results = yield* run(input.file, (client) =>
        client.connection
          .sendRequest("textDocument/completion", {
            textDocument: { uri: pathToFileURL(input.file).href },
            position: { line: input.line, character: input.character },
          })
          .catch(() => []),
      )
      return results.flat().filter(Boolean)
    })

    return Service.of({
      runtimeStats,
      init,
      status,
      hasClients,
      touchFile,
      diagnostics,
      hover,
      definition,
      references,
      implementation,
      documentSymbol,
      workspaceSymbol,
      prepareCallHierarchy,
      incomingCalls,
      outgoingCalls,
      rename,
      codeAction,
      completion,
    })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(Config.defaultLayer), Layer.provide(RuntimeFlags.defaultLayer))

export * as Diagnostic from "./diagnostic"

export * as LSP from "./lsp"
