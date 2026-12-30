import { bundledResources, profileDirectory } from "@redcode-ai/core/profile"
import path from "path"
import { Effect, Layer, Context, Option, Schema, Stream } from "effect"
import { FetchHttpClient, Headers, HttpClient, HttpClientRequest } from "effect/http"
import { Config } from "@/config/config"
import { InstanceState } from "@/effect/instance-state"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Flag } from "@redcode-ai/core/flag/flag"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { withTransientReadRetry } from "@/util/effect-http-client"
import { Global } from "@redcode-ai/core/global"
import * as Log from "@redcode-ai/core/util/log"
import { projectRoot } from "@/project/root"
import { WorkspacePartner } from "./workspace-partner"
import type { MessageV2 } from "./message-v2"
import { recoverWindow } from "../tool/read-history"
import type { Tool } from "../tool/tool"
import type { MessageID } from "./schema"
import type { DeepMutable } from "@redcode-ai/core/schema"

// See docs/notes/implemented/bug-fix/2026-09-16-nearby-instruction-budget.md.
const DEFAULT_INSTRUCTION_BUDGET = {
  maxSourceBytes: 1024 * 1024,
  maxTotalBytes: 64 * 1024,
  maxResolvedBytes: 32 * 1024,
  fetchTimeoutMs: 5_000,
} as const

const bytes = (content: string) => Buffer.byteLength(content.toWellFormed(), "utf8")

// Retention priority is independent of prompt order. Soul has its own budget.
const RETENTION = { agents: 0, memory: 1, config: 2 } as const
type SourceKind = keyof typeof RETENTION

// The inventory reports sizes and delivery status without copying instruction content.
export const SourceInfo = Schema.Struct({
  path: Schema.String,
  kind: Schema.Literals(["agents", "memory", "config"]),
  bytes: Schema.Number,
  status: Schema.Literals(["injected", "skipped", "dropped", "truncated", "missing", "empty"]),
  // 注入/被丢/被截断时的最终格式化字节（含来源类型与路径前缀）；missing/empty 无。
  effectiveBytes: Schema.optional(Schema.Number),
}).annotate({ identifier: "InstructionSource" })

export const Inventory = Schema.Struct({
  sources: Schema.Array(SourceInfo),
  totalBytes: Schema.Number,
  budget: Schema.Struct({
    maxSourceBytes: Schema.Number,
    maxTotalBytes: Schema.Number,
  }),
}).annotate({ identifier: "InstructionInventory" })
export type Inventory = Schema.Schema.Type<typeof Inventory>

// List whole paths only. Reserve room for the omitted count and the full sentence.
const MAX_BUDGET_MARKER_BYTES = 2048
const MARKER_ITEMS = 8

function droppedNotice(items: string[], limit: number) {
  const prefix = `[instruction budget] ${items.length} instruction source(s) dropped for exceeding instruction_budget.max_total_bytes (${limit}): `
  let remaining = MAX_BUDGET_MARKER_BYTES - bytes(prefix + `, and ${items.length} more.`)
  const shown: string[] = []
  for (const item of items) {
    if (shown.length === MARKER_ITEMS) break
    remaining -= bytes(item) + 2
    if (remaining < 0) break
    shown.push(item)
  }
  const rest = items.length - shown.length
  if (rest) shown.push(shown.length ? `and ${rest} more` : `${rest} source(s) omitted`)
  return prefix + shown.join(", ") + "."
}

const files = (disableClaudeCodePrompt: boolean) => [
  "AGENTS.md",
  ...(disableClaudeCodePrompt ? [] : ["CLAUDE.md"]),
  "CONTEXT.md", // deprecated
]

// Check both logical and resolved paths to exclude sibling directories and links outside the project.
// See docs/notes/implemented/bug-fix/2026-11-09-instruction-path-boundary-and-remote-cap.md.
export const isWithinRoot = (root: string, candidate: string) => {
  if (!AppFileSystem.contains(root, candidate) || path.relative(root, candidate) === "") return false
  try {
    return AppFileSystem.contains(AppFileSystem.resolve(root), AppFileSystem.resolve(candidate))
  } catch {
    // realpath 失败（权限、并发删除）时退回逻辑路径判定：链接逃逸是加固项，
    // 不能因为解析不出真实路径，连项目内的正常指令一起丢掉。
    return true
  }
}

export const isRuleFile = (file: string) => /[\\/](AGENTS|CLAUDE|CONTEXT)\.md$/i.test(file)

type Nearby = { filepath: string; content: string }
type History = Pick<Tool.Context, "messages" | "messageID" | "sessionID">

// Claims avoid duplicate reads in a parallel batch. Only results from earlier
// requests can prove the model saw a rule before it decided to write.
function receipts(messages: MessageV2.WithParts[], writer?: History) {
  const delivered = new Map<string, string[]>()
  const remember = (file: string, output: string) => {
    const previous = delivered.get(file)
    if (previous) previous.push(output)
    else delivered.set(file, [output])
  }
  for (const msg of messages) {
    if (writer && (msg.info.id === writer.messageID || msg.info.sessionID !== writer.sessionID)) continue
    for (const part of msg.parts) {
      if (part.type !== "tool" || part.state.status !== "completed" || part.state.time.compacted !== undefined) continue
      const tool = part.tool === "call_tool" ? part.state.input?.name : part.tool
      const meta = part.state.metadata
      if (tool !== "read" && tool !== "code_symbol" &&
        !(meta?.blocked === true && (tool === "edit" || tool === "write" || tool === "apply_patch"))) continue
      if (writer && tool === "read" && typeof meta?.readPath === "string" && isRuleFile(meta.readPath)) {
        remember(meta.readPath, part.state.output)
      }
      if (!Array.isArray(meta?.loaded)) continue
      for (const file of meta.loaded) {
        if (typeof file === "string") remember(file, part.state.output)
      }
    }
  }
  return delivered
}

// A read can span pages. Only count visible rows matching the current file,
// never just a readPath, a truncated marker or a page from another session.
function unreadLine(outputs: string[] | undefined, formatted: string, file: string, content: string) {
  if (!outputs?.length) return 1
  if (outputs.some((text) => text.includes(formatted + "\n</system-reminder>") ||
    text.includes(formatted + "\n\nInstructions from: "))) return
  const lines = content.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n").replace(/\n$/, "").split("\n")
  const seen = new Set<number>()
  for (const output of outputs) {
    if (!output.startsWith("<path>" + file + "</path>")) continue
    const page = recoverWindow(output)
    if (!page) continue
    page.lines.forEach((line, index) => {
      const row = page.first - 1 + index
      if (line === lines[row]) seen.add(row)
    })
  }
  const missing = lines.findIndex((_, index) => !seen.has(index))
  if (missing !== -1) return missing + 1
}

export function attach(output: string, items: Nearby[]) {
  return {
    output: items.length
      ? output + "\n\n<system-reminder>\n" + items.map((item) => item.content).join("\n\n") + "\n</system-reminder>"
      : output,
    loaded: items.map((item) => item.filepath),
  }
}

type Options = { memory?: boolean; agents?: boolean; partner?: WorkspacePartner.Snapshot | false }

export interface Interface {
  readonly clear: (messageID: MessageID) => Effect.Effect<void>
  readonly systemPaths: () => Effect.Effect<Set<string>, AppFileSystem.Error>
  readonly system: (options?: Options) => Effect.Effect<string[], AppFileSystem.Error>
  readonly describe: (options?: Options) => Effect.Effect<Inventory, AppFileSystem.Error>
  readonly find: (dir: string) => Effect.Effect<string | undefined, AppFileSystem.Error>
  readonly beforeWrite: (ctx: Tool.Context, paths: string[]) => Effect.Effect<Tool.ExecuteResult | undefined>
  readonly resolve: (
    messages: MessageV2.WithParts[],
    filepath: string,
    messageID: MessageID,
  ) => Effect.Effect<{ filepath: string; content: string }[], AppFileSystem.Error>
}

export class Service extends Context.Service<Service, Interface>()("@redcode/Instruction") {}

export const layer: Layer.Layer<
  Service,
  never,
  AppFileSystem.Service | Config.Service | Global.Service | HttpClient.HttpClient | RuntimeFlags.Service
> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const cfg = yield* Config.Service
    const fs = yield* AppFileSystem.Service
    const global = yield* Global.Service
    const flags = yield* RuntimeFlags.Service
    const http = HttpClient.filterStatusOk(withTransientReadRetry(yield* HttpClient.HttpClient))
    const globalFiles = [
      path.join(global.config, "AGENTS.md"),
      ...(!bundledResources() && !flags.disableClaudeCodePrompt ? [path.join(global.home, ".claude", "CLAUDE.md")] : []),
    ]
    const instructionFiles = files(flags.disableClaudeCodePrompt)

    const state = yield* InstanceState.make(
      Effect.fn("Instruction.state")(() =>
        Effect.succeed({
          // Track which instruction files have already been attached for a given assistant message.
          claims: new Map<MessageID, Set<string>>(),
        }),
      ),
    )

    const relative = Effect.fnUntraced(function* (instruction: string) {
      const ctx = yield* InstanceState.context
      return Flag.REDCODE_DISABLE_PROJECT_CONFIG
        ? yield* fs.globUp(instruction, global.config, global.config)
        : yield* fs.globUp(instruction, ctx.directory, ctx.worktree)
    })

    const read = Effect.fnUntraced(function* (filepath: string, required = false) {
      return yield* fs.readFileString(filepath).pipe(
        Effect.timeout("30 seconds"),
        Effect.catch((error) => {
          if (required) return Effect.die(new Error("Cannot read project instructions: " + filepath, { cause: error }))
          Log.Default.warn("Instruction source unavailable", { filepath })
          return Effect.succeed("")
        }),
      )
    })

    // Count streamed bytes even if Content-Length is absent or inaccurate.
    // See docs/notes/implemented/bug-fix/2026-11-09-instruction-path-boundary-and-remote-cap.md.
    const fetch = Effect.fnUntraced(function* (url: string, maxBytes: number, timeout: number) {
      // 日志只留协议 + 主机 + 路径：查询串可能携带访问令牌，不能原样进日志。
      const label = (() => {
        try {
          const parsed = new URL(url)
          return `${parsed.protocol}//${parsed.host}${parsed.pathname}`
        } catch {
          // 配置层已校验过 URL 形状，这里只兜畸形输入；不回显原文以免泄漏
          return "(invalid url)"
        }
      })()
      const read = Effect.gen(function* () {
        const res = yield* http.execute(HttpClientRequest.get(url))
        const declared = Option.getOrUndefined(Headers.get(res.headers, "content-length"))
        if (declared !== undefined && Number(declared) > maxBytes) {
          Log.Default.warn(
            `Instruction source skipped, Content-Length ${declared} over instruction_budget.max_source_bytes (${maxBytes}): ${label}`,
          )
          return ""
        }
        const chunks: Uint8Array[] = []
        let total = 0
        let overflow = false
        yield* res.stream.pipe(
          Stream.runForEachWhile((chunk) =>
            Effect.sync(() => {
              if (total + chunk.byteLength > maxBytes) {
                overflow = true
                return false
              }
              chunks.push(chunk)
              total += chunk.byteLength
              return true
            }),
          ),
        )
        if (overflow) {
          Log.Default.warn(
            `Instruction source skipped, response over instruction_budget.max_source_bytes (${maxBytes}): ${label}`,
          )
          return ""
        }
        return new TextDecoder().decode(Buffer.concat(chunks, total))
      })
      // The timeout covers both headers and response body.
      return yield* read.pipe(
        Effect.timeout(timeout),
        Effect.catch((error) => {
          Log.Default.warn(`Instruction source fetch failed: ${label} (${error._tag})`)
          return Effect.succeed("")
        }),
      )
    })

    const clear = Effect.fn("Instruction.clear")(function* (messageID: MessageID) {
      const s = yield* InstanceState.get(state)
      s.claims.delete(messageID)
    })

    const discoverSources = Effect.fnUntraced(function* (config: Config.Info, partner?: string, workspaceV2 = false) {
      const ctx = yield* InstanceState.context
      const root = projectRoot(ctx)
      const local = path.join(root, profileDirectory())
      const globalMemory = path.join(global.config, "MEMORY.md")
      const protect = workspaceV2 || partner || WorkspacePartner.marked(root)
      const found = new Map<string, SourceKind>()
      const add = (file: string, kind: SourceKind) => {
        const resolved = path.resolve(file)
        // Explicit instruction globs share the active workspace’s memory selection.
        if (
          kind === "config" &&
          (WorkspacePartner.isDiary(resolved) ||
            AppFileSystem.contains(path.join(local, "souls"), resolved) ||
            (protect && AppFileSystem.contains(path.join(global.config, "souls"), resolved)) ||
            (protect && !path.relative(path.join(root, WorkspacePartner.relative()), resolved)) ||
            ((partner || workspaceV2) && !path.relative(path.join(local, "MEMORY.md"), resolved)) ||
            !path.relative(globalMemory, resolved))
        ) return
        if (!found.has(resolved)) found.set(resolved, kind)
      }

      for (const file of globalFiles) {
        if (yield* fs.existsSafe(file)) {
          add(file, "agents")
          break
        }
      }

      // The first project-level match wins so we don't stack AGENTS.md/CLAUDE.md from every ancestor.
      if (!Flag.REDCODE_DISABLE_PROJECT_CONFIG) {
        for (const file of instructionFiles) {
          const matches = yield* fs
            .findUp(file, ctx.directory, ctx.worktree)
            .pipe(Effect.orDie)
          if (matches.length > 0) {
            matches.forEach((item) => add(item, "agents"))
            break
          }
        }
      }

      // V2 replaces only the project MEMORY.md. Global lessons still precede the workspace opening.
      if (yield* fs.existsSafe(globalMemory)) add(globalMemory, "memory")
      if (!Flag.REDCODE_DISABLE_PROJECT_CONFIG) {
        const projectMemory = partner ?? path.join(local, "MEMORY.md")
        if (partner || (!workspaceV2 && (yield* fs.existsSafe(projectMemory)))) add(projectMemory, "memory")
      }

      if (config.instructions) {
        for (const raw of config.instructions) {
          if (raw.startsWith("https://") || raw.startsWith("http://")) continue
          const instruction = raw.startsWith("~/") ? path.join(global.home, raw.slice(2)) : raw
          const matches = yield* (
            path.isAbsolute(instruction)
              ? fs.glob(path.basename(instruction), {
                  cwd: path.dirname(instruction),
                  absolute: true,
                  include: "file",
                })
              : relative(instruction)
          ).pipe(Effect.catch(() => Effect.succeed([] as string[])))
          matches.forEach((item) => add(item, "config"))
        }
      }

      return found
    })

    const discover = (config: Config.Info, partner?: string, workspaceV2 = false) => discoverSources(config, partner, workspaceV2).pipe(
      Effect.timeout("30 seconds"),
      Effect.catch(() => Effect.die(new Error("Instruction discovery timed out"))),
    )

    const systemPaths = Effect.fn("Instruction.systemPaths")(function* (config?: Config.Info) {
      const root = projectRoot(yield* InstanceState.context)
      const found = yield* discover(
        config ?? (yield* cfg.get()),
        WorkspacePartner.marked(root) ? path.join(root, WorkspacePartner.relative()) : undefined,
        true,
      )
      return new Set(found.keys())
    })

    const evaluate = Effect.fn("Instruction.evaluate")(function* (options?: Options) {
      const config = yield* cfg.get()
      const maxSourceBytes = config.instruction_budget?.max_source_bytes ?? DEFAULT_INSTRUCTION_BUDGET.maxSourceBytes
      const maxTotalBytes = config.instruction_budget?.max_total_bytes ?? DEFAULT_INSTRUCTION_BUDGET.maxTotalBytes
      const root = projectRoot(yield* InstanceState.context)
      const partner = options?.memory === false
        ? false
        : options?.partner ?? (yield* WorkspacePartner.open(root).pipe(Effect.orDie))
      const source = partner ? WorkspacePartner.source(partner) : undefined
      const discovered = [...(yield* discover(config, source, !!partner && partner.version === 2))].filter(
        ([, kind]) =>
          (options?.memory !== false || kind !== "memory") &&
          (options?.agents !== false || kind !== "agents"),
      )
      const urls = (config.instructions ?? []).filter(
        (item) => item.startsWith("https://") || item.startsWith("http://"),
      )

      const files = yield* Effect.forEach(
        discovered,
        ([file, kind]) => partner && file === source
          ? Effect.succeed(WorkspacePartner.opening(partner))
          : read(file, kind === "agents"),
        { concurrency: 8 },
      )
      const timeout = config.instruction_budget?.fetch_timeout_ms ?? DEFAULT_INSTRUCTION_BUDGET.fetchTimeoutMs
      const remote = yield* Effect.forEach(urls, (url) => fetch(url, maxSourceBytes, timeout), { concurrency: 4 })

      // The report and the prompt share each inclusion decision and byte count.
      type Entry = DeepMutable<typeof SourceInfo.Type>
      const report: Entry[] = []
      const sources: { entry: Entry; text: string; size: number; order: number }[] = []
      function add(path: string, kind: SourceKind, content: string) {
        const entry: Entry = { path, kind, bytes: bytes(content), status: "empty" }
        report.push(entry)
        if (!content) return
        if (entry.bytes > maxSourceBytes) {
          entry.status = "skipped"
          Log.Default.warn(
            `Instruction source skipped, over instruction_budget.max_source_bytes (${maxSourceBytes}): ${entry.bytes} bytes: ${path}`,
          )
          return
        }
        const text = `${kind === "memory" ? "Engineering memory from" : "Instructions from"}: ${path}\n${content}`
        entry.status = "injected"
        entry.effectiveBytes = bytes(text)
        sources.push({ entry, text, size: entry.effectiveBytes, order: sources.length })
      }
      discovered.forEach(([file, kind], i) => add(file, kind, files[i]))
      urls.forEach((url, i) => add(url, "config", remote[i]))

      let total = sources.reduce((sum, item) => sum + item.size, 0)
      const dropped: string[] = []
      if (total > maxTotalBytes) {
        // Evict lower-priority and later sources first, then restore prompt order.
        sources.sort((a, b) => RETENTION[a.entry.kind] - RETENTION[b.entry.kind] || a.order - b.order)
        while (sources.length > 1 && total > maxTotalBytes) {
          const removed = sources.pop()!
          removed.entry.status = "dropped"
          total -= removed.size
          dropped.push(removed.entry.path)
        }
        sources.sort((a, b) => a.order - b.order)
      }
      if (total > maxTotalBytes) {
        const only = sources[0]
        // encodeInto stops before the first character that cannot fit, including surrogate pairs.
        const { read } = new TextEncoder().encodeInto(only.text, new Uint8Array(maxTotalBytes))
        only.text = `${only.text.slice(0, read)}\n[instruction budget] truncated at ${maxTotalBytes} bytes (instruction_budget.max_total_bytes).`
        total = bytes(only.text)
        only.entry.effectiveBytes = total
        only.entry.status = "truncated"
        Log.Default.warn(`Instruction source truncated to instruction_budget.max_total_bytes (${maxTotalBytes}): ${only.entry.path}`)
      }

      // docs/notes/implemented/architecture/2026-11-17-code-prompt-voice-ownership.md
      const parts = sources.map((item) => item.text)
      if (parts.length) {
        parts.unshift(
          "Follow applicable project and global instructions over default engineering workflow. Engineering memories are prior context: apply relevant facts and lessons, checking conflicts against current instructions.",
        )
      }
      if (dropped.length) {
        const notice = droppedNotice(dropped, maxTotalBytes)
        Log.Default.warn(notice)
        parts.push(notice)
      }
      return { parts, report, total, maxSourceBytes, maxTotalBytes }
    })

    const system = Effect.fn("Instruction.system")(function* (options?: Options) {
      const { parts } = yield* evaluate(options)
      return parts
    })

    // 261107 Red 注入清单：谁被注入、各占多少字节、谁被预算丢弃。只给用户/HTTP 面，
    // 不进模型上下文。
    const describe = Effect.fn("Instruction.describe")(function* (options?: Options) {
      const { report, total, maxSourceBytes, maxTotalBytes } = yield* evaluate(options)
      return { sources: report, totalBytes: total, budget: { maxSourceBytes, maxTotalBytes } }
    })

    const find = Effect.fn("Instruction.find")(function* (dir: string) {
      for (const file of instructionFiles) {
        const filepath = path.resolve(path.join(dir, file))
        if (yield* fs.existsSafe(filepath)) return filepath
      }
      return undefined
    })

    const nearby = Effect.fnUntraced(function* (
      paths: string[],
      messages: MessageV2.WithParts[],
      messageID: MessageID,
      writer?: History,
    ) {
      const batch: { items: Nearby[]; deferred?: { file: string; reason: string; offset: number } } = { items: [] }
      if (Flag.REDCODE_DISABLE_PROJECT_CONFIG) return batch
      const root = path.resolve(yield* InstanceState.directory)
      const dirs = new Set<string>()
      for (const file of paths) {
        let dir = path.dirname(path.resolve(file))
        while (!dirs.has(dir) && isWithinRoot(root, dir)) {
          dirs.add(dir)
          dir = path.dirname(dir)
        }
      }
      if (!dirs.size) return batch
      const config = yield* cfg.get()
      const maxSourceBytes = config.instruction_budget?.max_source_bytes ?? DEFAULT_INSTRUCTION_BUDGET.maxSourceBytes
      const maxResolvedBytes =
        config.instruction_budget?.max_resolved_bytes ?? DEFAULT_INSTRUCTION_BUDGET.maxResolvedBytes
      // The root is excluded above. Only explicit globs can pin a descendant.
      const sys = config.instructions?.length ? yield* systemPaths(config) : undefined
      const prior = receipts(messages, writer)
      let resolvedBytes = 0
      const s = yield* InstanceState.get(state)
      for (const dir of dirs) {
        const found = yield* find(dir)
        if (!found || sys?.has(found) || !isWithinRoot(root, found)) continue
        if (!writer && (found === path.resolve(paths[0]) || prior.has(found) || s.claims.get(messageID)?.has(found))) continue
        const content = yield* read(found, true)
        if (!content) continue
        const formatted = "Instructions from: " + found + "\n" + content
        const offset = writer ? unreadLine(prior.get(found), formatted, found, content) : 1
        if (offset === undefined) continue
        const size = bytes(formatted)
        const rawBytes = bytes(content)
        const reason = rawBytes > maxSourceBytes ? "max_source_bytes"
          : resolvedBytes + size > maxResolvedBytes ? "max_resolved_bytes" : undefined
        if (reason) {
          const single = reason === "max_source_bytes"
          Log.Default.warn("Nearby instruction skipped, over instruction_budget." + reason, {
            path: found, bytes: single ? rawBytes : size, limit: single ? maxSourceBytes : maxResolvedBytes,
          })
          // A batch may span many directories. Report one missing source at a
          // time and never mark a path as loaded just for showing its name.
          if (writer && !batch.deferred) batch.deferred = { file: found, reason, offset }
          continue
        }
        if (!writer) {
          const claims = s.claims.get(messageID) ?? new Set<string>()
          if (claims.has(found)) continue
          claims.add(found)
          s.claims.set(messageID, claims)
        }
        resolvedBytes += size
        batch.items.push({ filepath: found, content: formatted })
      }
      return batch
    })

    const resolve = Effect.fn("Instruction.resolve")(function* (
      messages: MessageV2.WithParts[],
      filepath: string,
      messageID: MessageID,
    ) {
      return (yield* nearby([filepath], messages, messageID)).items
    })

    const beforeWrite: Interface["beforeWrite"] = Effect.fn("Instruction.beforeWrite")(function* (ctx: Tool.Context, paths: string[]) {
      const { items, deferred } = yield* nearby(paths, ctx.messages, ctx.messageID, ctx).pipe(Effect.orDie)
      if (!items.length && !deferred) return
      const patterns = items.map((item) => item.filepath)
      if (deferred) patterns.push(deferred.file)
      yield* ctx.ask({ permission: "read", patterns, always: [], metadata: {} })
      const reason = deferred
        ? "No files changed. Project instructions exceed instruction_budget." + deferred.reason +
          ". Before retrying, read " + JSON.stringify(deferred.file) + " with expand=true, offset=" +
          deferred.offset + " and continue through the remaining pages."
        : "No files changed. Review these project instructions, then revise or retry the edit."
      const notice = attach(reason, items)
      return {
        title: "Review project instructions",
        output: notice.output,
        metadata: { blocked: true, loaded: notice.loaded },
      }
    })

    return Service.of({ clear, systemPaths, system, describe, find, resolve, beforeWrite })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(Config.defaultLayer),
  Layer.provide(Global.layer),
  Layer.provide(AppFileSystem.defaultLayer),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(RuntimeFlags.defaultLayer),
)

export function loaded(messages: MessageV2.WithParts[]) {
  return new Set(receipts(messages).keys())
}

export * as Instruction from "./instruction"
