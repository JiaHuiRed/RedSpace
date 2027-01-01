import { bundledResources, profileDirectory } from "@redcode-ai/core/profile"
import path from "path"
import { serviceUse } from "@/effect/service-use"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Context, Effect, Fiber, Layer, Schema, Stream } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { ChildProcess } from "effect/process"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"

import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { Global } from "@redcode-ai/core/global"
import * as Log from "@redcode-ai/core/util/log"
import { sanitizedProcessEnv } from "@redcode-ai/core/util/redcode-process"
import { which } from "@/util/which"
import { NonNegativeInt } from "@redcode-ai/core/schema"
import * as FFF from "./fff"

const log = Log.create({ service: "ripgrep" })
const VERSION = "15.1.0"
const PLATFORM = {
  "arm64-darwin": { platform: "aarch64-apple-darwin", extension: "tar.gz" },
  "arm64-linux": { platform: "aarch64-unknown-linux-gnu", extension: "tar.gz" },
  "x64-darwin": { platform: "x86_64-apple-darwin", extension: "tar.gz" },
  "x64-linux": { platform: "x86_64-unknown-linux-musl", extension: "tar.gz" },
  "arm64-win32": { platform: "aarch64-pc-windows-msvc", extension: "zip" },
  "ia32-win32": { platform: "i686-pc-windows-msvc", extension: "zip" },
  "x64-win32": { platform: "x86_64-pc-windows-msvc", extension: "zip" },
} as const

const TimeStats = Schema.Struct({
  secs: NonNegativeInt,
  nanos: NonNegativeInt,
  human: Schema.String,
})

const Stats = Schema.Struct({
  elapsed: TimeStats,
  searches: NonNegativeInt,
  searches_with_match: NonNegativeInt,
  bytes_searched: NonNegativeInt,
  bytes_printed: NonNegativeInt,
  matched_lines: NonNegativeInt,
  matches: NonNegativeInt,
})

const PathText = Schema.Struct({
  text: Schema.String,
})

const Begin = Schema.Struct({
  type: Schema.Literal("begin"),
  data: Schema.Struct({
    path: PathText,
  }),
})

export const SearchMatch = Schema.Struct({
  path: PathText,
  lines: Schema.Struct({
    text: Schema.String,
  }),
  line_number: NonNegativeInt,
  absolute_offset: NonNegativeInt,
  submatches: Schema.Array(
    Schema.Struct({
      match: Schema.Struct({
        text: Schema.String,
      }),
      start: NonNegativeInt,
      end: NonNegativeInt,
    }),
  ),
})

export const Match = Schema.Struct({
  type: Schema.Literal("match"),
  data: SearchMatch,
})

// Context rows are neighbors, not hits. rg uses `bytes` instead of `text`
// for undecodable lines; don't fail an otherwise valid text search on them.
const Neighbor = Schema.Struct({
  type: Schema.Literal("context"),
  data: Schema.Struct({
    path: PathText,
    line_number: NonNegativeInt,
    lines: Schema.Struct({ text: Schema.optional(Schema.String) }),
  }),
})

const End = Schema.Struct({
  type: Schema.Literal("end"),
  data: Schema.Struct({
    path: PathText,
    binary_offset: Schema.NullOr(NonNegativeInt),
    stats: Stats,
  }),
})

const Summary = Schema.Struct({
  type: Schema.Literal("summary"),
  data: Schema.Struct({
    elapsed_total: TimeStats,
    stats: Stats,
  }),
})

const Result = Schema.Union([Begin, Match, Neighbor, End, Summary])
const decodeResult = Schema.decodeUnknownEffect(Schema.fromJsonString(Result))

export type Result = Schema.Schema.Type<typeof Result>
export type Match = Schema.Schema.Type<typeof Match>
export type Item = Match["data"]
export type Begin = Schema.Schema.Type<typeof Begin>
export type End = Schema.Schema.Type<typeof End>
export type Summary = Schema.Schema.Type<typeof Summary>
export type Row = Match["data"]

export interface SearchResult {
  items: Item[]
  context?: Map<string, Map<number, string>>
  partial: boolean
  diagnostic?: string
  /** 命中数触到 maxMatches，后面的匹配没有收集 */
  capped: boolean
  /** JSON records omitted before parsing or collection. */
  oversized?: boolean
  omitted?: { line: number; offset: number }
  byteLimit?: boolean
  timedOut?: boolean
}

interface ScanInput {
  cwd: string
  /** Only opt in for names the caller can disclose without another permission check. */
  diagnosticPath?: (relative: string) => boolean
}

export interface FilesInput extends ScanInput {
  /** Opt in only when the caller can report incomplete enumeration alongside the paths. */
  onPartial?: (diagnostic?: string) => void
  /** A relative path that must appear in the normal, ignore-aware file list. */
  exact?: string
  glob?: string[]
  hidden?: boolean
  follow?: boolean
  maxDepth?: number
  signal?: AbortSignal
}

export interface SearchInput extends ScanInput {
  pattern: string
  /** Single-file, single-literal content search only. */
  locateOversized?: boolean
  glob?: string[]
  /** Unlike negative path globs this skips files only, never a directory's descendants. */
  excludeFileGlob?: string
  context?: number
  /** Fix the candidate order before applying the global match and byte caps. */
  stable?: boolean
  /** 传给 rg 的 --max-count，注意这是"每个文件"的上限，不封顶总量 */
  limit?: number
  /** 总命中数上限（跨文件）。超出后不再解析、不再驻留，但仍会把 stdout 读完 */
  maxMatches?: number
  budget?: { recordBytes: number; totalBytes: number; maxDurationMs?: number }
  follow?: boolean
  file?: string[]
  signal?: AbortSignal
}

export interface TreeInput {
  cwd: string
  limit?: number
  signal?: AbortSignal
}

export interface Interface extends Effect.Success<typeof FFF.make> {
  readonly files: (input: FilesInput) => Stream.Stream<string, PlatformError | Error>
  readonly tree: (input: TreeInput) => Effect.Effect<string, PlatformError | Error>
  readonly search: (input: SearchInput) => Effect.Effect<SearchResult, PlatformError | Error>
}

export class Service extends Context.Service<Service, Interface>()("@redcode/Ripgrep") {}

export const use = serviceUse(Service)

function env() {
  const env = sanitizedProcessEnv()
  delete env.RIPGREP_CONFIG_PATH
  return env
}

function aborted(signal?: AbortSignal) {
  const err = signal?.reason
  if (err instanceof Error) return err
  const out = new Error("Aborted")
  out.name = "AbortError"
  return out
}

function waitForAbort(signal?: AbortSignal) {
  if (!signal) return Effect.never
  return Effect.callback<never, Error>((resume) => {
    const onabort = () => resume(Effect.fail(aborted(signal)))
    if (signal.aborted) return onabort()
    signal.addEventListener("abort", onabort, { once: true })
    return Effect.sync(() => signal.removeEventListener("abort", onabort))
  })
}

function error(stderr: string, code: number | ChildProcess.Signal) {
  const detail = stderr.trim()
  const err = typeof code === "number"
    ? new Error(detail || `ripgrep failed with code ${code}`)
    : Object.assign(new Error(`ripgrep terminated by signal ${code}${detail ? `: ${detail}` : ""}`), { signal: code })
  err.name = "RipgrepError"
  return err
}

function clean(file: string) {
  return path.normalize(file.replace(/^\.[\\/]/, ""))
}

// rg localizes OS messages. Project a few relative names and stable error codes,
// never arbitrary stderr, absolute paths, or the input of a failed regex.
function scanDiagnostic(stderr: string, input: ScanInput) {
  if (/^(?:rg: )?regex parse error:/i.test(stderr)) return "regex parse error: check the pattern or use literal search."
  if (/^(?:rg: )?error parsing glob/i.test(stderr)) return "Invalid glob pattern."
  const notes = new Set<string>()
  const windows = process.platform === "win32"
  for (const line of stderr.split(/\r?\n/)) {
    const match = /^rg: (.+?): .+\(os error (\d{1,6})\)$/.exec(line)
    if (!match) continue
    const code = Number(match[2])
    const missing = code === 2 || (windows && code === 3)
    const denied = windows ? code === 5 : code === 13 || code === 1
    const reason = missing ? "not found" : denied ? "permission denied" : `OS error ${code}`
    const file = match[1]
    const relative = clean(file)
    const disclose = Buffer.byteLength(file) <= 128 && !/[\p{C}:]/u.test(file) &&
      !path.win32.isAbsolute(relative) && !file.split(/[\\/]/).includes("..") && input.diagnosticPath?.(relative)
    notes.add(disclose ? `${relative}: ${reason}` : reason)
    if (notes.size === 3) break
  }
  return [...notes].join("; ") || "Some paths could not be inspected (ripgrep exit 2)."
}

function row(data: Row): Row {
  return {
    ...data,
    path: {
      ...data.path,
      text: clean(data.path.text),
    },
  }
}

// rg --json embeds the whole matching line. splitLines would materialize even
// a 245 MB record before the display cap can run. Discard through LF, continuing
// to drain stdout so rg can exit and later small matches remain searchable.
function records<E>(stdout: Stream.Stream<Uint8Array, E>, limit: number, skipped: () => void) {
  const line = Buffer.allocUnsafe(limit)
  let used = 0
  return stdout.pipe(
    Stream.concat(Stream.make(Uint8Array.of(10))),
    Stream.map((chunk) => {
      const rows: string[] = []
      let offset = 0
      while (offset < chunk.length) {
        const newline = chunk.indexOf(10, offset)
        const end = newline < 0 ? chunk.length : newline
        const size = end - offset
        if (used >= 0 && used + size > limit) {
          skipped()
          used = -1
        }
        if (used >= 0) {
          line.set(chunk.subarray(offset, end), used)
          used += size
        }
        if (newline < 0) break
        if (used > 0) rows.push(line.toString("utf8", 0, used))
        used = 0
        offset = end + 1
      }
      return rows
    }),
    Stream.flattenIterable,
  )
}

function parse(line: string) {
  return decodeResult(line).pipe(Effect.mapError((cause) => new Error("invalid ripgrep output", { cause })))
}

// Drain every stderr chunk to avoid blocking rg, retaining only a bounded prefix.
const diagnostics = Effect.fnUntraced(function* (stderr: Stream.Stream<Uint8Array, PlatformError>) {
  const buffer = Buffer.alloc(4096)
  const size = yield* Stream.runFold(
    stderr,
    () => 0,
    (used, chunk) => {
      const take = Math.min(chunk.length, buffer.length - used)
      if (take > 0) buffer.set(chunk.subarray(0, take), used)
      return used + take
    },
  )
  const text = buffer.toString("utf8", 0, size)
  // A split UTF-8 character can expand to a replacement character. Write back only complete characters.
  if (Buffer.byteLength(text) <= buffer.length) return text
  const end = buffer.write(text)
  return buffer.toString("utf8", 0, end)
})

function filesArgs(input: FilesInput) {
  const args = ["--no-config", "--files", "--glob=!.git/*"]
  if (input.exact) {
    args.push("--null", "--path-separator=/")
    const name = path.basename(input.exact)
    // Unlike a positive --glob or a file argument, a type filter respects ignores.
    if (/^[\w.-]+$/.test(name)) args.push(`--type-add=redexact:${name}`, "--type=redexact")
  }
  if (input.follow) args.push("--follow")
  if (input.hidden !== false) args.push("--hidden")
  if (input.hidden === false) args.push("--glob=!.*")
  if (input.maxDepth !== undefined) args.push(`--max-depth=${input.maxDepth}`)
  if (input.glob) {
    for (const glob of input.glob) args.push(`--glob=${glob}`)
  }
  args.push(".")
  return args
}

function searchArgs(input: SearchInput, offsets = false) {
  const args = ["--no-config", "--hidden", "--glob=!.git/*"]
  if (offsets) args.push("--no-filename", "--color=never", "--encoding=none", "--only-matching", "--line-number", "--byte-offset")
  else args.push("--json")
  if (input.excludeFileGlob) args.push(`--type-add=redskip:${input.excludeFileGlob}`, "--type-not=redskip")
  if (input.stable) args.push("--sort=path")
  if (input.context) args.push(`--context=${input.context}`)
  if (input.follow) args.push("--follow")
  if (input.glob) {
    for (const glob of input.glob) args.push(`--glob=${glob}`)
  }
  if (input.limit) args.push(`--max-count=${input.limit}`)
  args.push("--", input.pattern, ...(input.file ?? ["."]))
  return args
}

function raceAbort<A, E, R>(effect: Effect.Effect<A, E, R>, signal?: AbortSignal) {
  return signal ? effect.pipe(Effect.raceFirst(waitForAbort(signal))) : effect
}

export const layer: Layer.Layer<Service, never, AppFileSystem.Service | ChildProcessSpawner | HttpClient.HttpClient> =
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const fs = yield* AppFileSystem.Service
      const http = HttpClient.filterStatusOk(yield* HttpClient.HttpClient)
      const spawner = yield* ChildProcessSpawner

      const run = Effect.fnUntraced(function* (command: string, args: string[], opts?: { cwd?: string }) {
        const handle = yield* spawner.spawn(
          ChildProcess.make(command, args, { cwd: opts?.cwd, extendEnv: true, stdin: "ignore" }),
        )
        const [stdout, stderr, status] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(handle.stdout)),
            Stream.mkString(Stream.decodeText(handle.stderr)),
            handle.exitStatus,
          ],
          { concurrency: "unbounded" },
        )
        if (status._tag === "Signaled") return yield* Effect.fail(error(stderr || stdout, status.signal))
        return { stdout, stderr, code: status.code }
      }, Effect.scoped)

      const extract = Effect.fnUntraced(function* (
        archive: string,
        config: (typeof PLATFORM)[keyof typeof PLATFORM],
        target: string,
      ) {
        const dir = yield* fs.makeTempDirectoryScoped({ directory: Global.Path.bin, prefix: "ripgrep-" })

        if (config.extension === "zip") {
          const shell = (yield* Effect.sync(() => which("powershell.exe") ?? which("pwsh.exe"))) ?? "powershell.exe"
          const result = yield* run(shell, [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `$global:ProgressPreference = 'SilentlyContinue'; Expand-Archive -LiteralPath '${archive.replaceAll("'", "''")}' -DestinationPath '${dir.replaceAll("'", "''")}' -Force`,
          ])
          if (result.code !== 0) {
            return yield* Effect.fail(error(result.stderr || result.stdout, result.code))
          }
        }

        if (config.extension === "tar.gz") {
          const result = yield* run("tar", ["-xzf", archive, "-C", dir])
          if (result.code !== 0) {
            return yield* Effect.fail(error(result.stderr || result.stdout, result.code))
          }
        }

        const extracted = path.join(
          dir,
          `ripgrep-${VERSION}-${config.platform}`,
          process.platform === "win32" ? "rg.exe" : "rg",
        )
        if (!(yield* fs.isFile(extracted))) {
          return yield* Effect.fail(new Error(`ripgrep archive did not contain executable: ${extracted}`))
        }

        yield* fs.copyFile(extracted, target)
        if (process.platform === "win32") return
        yield* fs.chmod(target, 0o755)
      }, Effect.scoped)

      const filepath = yield* Effect.cached(
        Effect.gen(function* () {
          const resources = bundledResources()
          if (resources && process.platform === "win32") {
            const bundled = path.join(resources, "bin", "rg.exe")
            if (yield* fs.isFile(bundled).pipe(Effect.orDie)) return bundled
            return yield* Effect.fail(new Error(`Missing bundled ripgrep: ${bundled}`))
          }
          const system = yield* Effect.sync(() => which(process.platform === "win32" ? "rg.exe" : "rg"))
          if (system && (yield* fs.isFile(system).pipe(Effect.orDie))) return system

          const target = path.join(Global.Path.bin, `rg${process.platform === "win32" ? ".exe" : ""}`)
          if (yield* fs.isFile(target).pipe(Effect.orDie)) return target

          const platformKey = `${process.arch}-${process.platform}` as keyof typeof PLATFORM
          const config = PLATFORM[platformKey]
          if (!config) {
            return yield* Effect.fail(new Error(`unsupported platform for ripgrep: ${platformKey}`))
          }

          const filename = `ripgrep-${VERSION}-${config.platform}.${config.extension}`
          const url = `https://github.com/BurntSushi/ripgrep/releases/download/${VERSION}/${filename}`
          const archive = path.join(Global.Path.bin, filename)

          log.info("downloading ripgrep", { url })
          yield* fs.ensureDir(Global.Path.bin).pipe(Effect.orDie)

          const bytes = yield* HttpClientRequest.get(url).pipe(
            http.execute,
            Effect.flatMap((response) => response.arrayBuffer),
            Effect.mapError((cause) => (cause instanceof Error ? cause : new Error(String(cause)))),
          )
          if (bytes.byteLength === 0) {
            return yield* Effect.fail(new Error(`failed to download ripgrep from ${url}`))
          }

          yield* fs.writeWithDirs(archive, new Uint8Array(bytes))
          yield* extract(archive, config, target)
          yield* fs.remove(archive, { force: true }).pipe(Effect.ignore)
          return target
        }),
      )

      const check = Effect.fnUntraced(function* (cwd: string) {
        if (yield* fs.isDir(cwd).pipe(Effect.orDie)) return
        return yield* Effect.fail(
          Object.assign(new Error(`No such file or directory: '${cwd}'`), {
            code: "ENOENT",
            errno: -2,
            path: cwd,
          }),
        )
      })

      const command = Effect.fnUntraced(function* (cwd: string, args: string[]) {
        const binary = yield* filepath
        return ChildProcess.make(binary, args, {
          cwd,
          env: env(),
          extendEnv: true,
          stdin: "ignore",
        })
      })

      const files: Interface["files"] = (input) => {
        // Let downstream pulls pace stdout. Ending the stream early also closes the process scope.
        const stream = Stream.unwrap(
          Effect.gen(function* () {
            if (input.signal?.aborted) return yield* Effect.fail(aborted(input.signal))
            yield* check(input.cwd)
            const handle = yield* spawner.spawn(yield* command(input.cwd, filesArgs(input)))
            const stderr = yield* diagnostics(handle.stderr).pipe(Effect.forkScoped)
            let emitted = false
            const finish = Effect.gen(function* () {
              const status = yield* handle.exitStatus
              if (status._tag === "Signaled") return yield* Effect.fail(error("interrupted", status.signal))
              const code = status.code
              if (code === 2) {
                const detail = scanDiagnostic(yield* Fiber.join(stderr), input)
                if (emitted && input.onPartial) return input.onPartial(detail)
                return yield* Effect.fail(error(detail, code))
              }
              if (code !== 0 && code !== 1) return yield* Effect.fail(error("", code))
            })
            if (input.exact) {
              const exact = input.exact
              const target = Buffer.from(`\0./${exact.split(path.sep).join("/")}\0`)
              let tail = Buffer.from([0])
              return handle.stdout.pipe(
                Stream.concat(Stream.fromEffectDrain(finish)),
                Stream.filter((chunk) => {
                  const data = Buffer.concat([tail, chunk])
                  tail = data.subarray(1 - target.length)
                  return data.includes(target)
                }),
                Stream.take(1),
                Stream.map(() => exact),
              )
            }
            return Stream.decodeText(handle.stdout).pipe(
              Stream.splitLines,
              Stream.filter((line) => line.length > 0),
              Stream.map((line) => {
                emitted = true
                return clean(line)
              }),
              Stream.concat(Stream.fromEffectDrain(finish)),
            )
          }),
        )
        return input.signal ? stream.pipe(Stream.interruptWhen(waitForAbort(input.signal))) : stream
      }

      // The JSON record contains the entire line. Only on an overflow, ask rg for
      // offsets without the line, then stop at the first missing hit.
      const locate = Effect.fnUntraced(function* (input: SearchInput, items: Item[]) {
        const seen = new Set(items.map((item) => item.line_number))
        const args = searchArgs({ ...input, context: 0 }, true)
        const handle = yield* spawner.spawn(yield* command(input.cwd, args))
        yield* diagnostics(handle.stderr).pipe(Effect.forkScoped)
        const hit = yield* handle.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.take(256),
          Stream.map((line) => /^(\d+):(\d+):/.exec(line)),
          Stream.filter((match): match is RegExpExecArray => !!match && !seen.has(Number(match[1]))),
          Stream.runHead,
        )
        if (hit._tag === "Some") return { line: Number(hit.value[1]), offset: Number(hit.value[2]) }
      })

      const search: Interface["search"] = Effect.fn("Ripgrep.search")(function* (input: SearchInput) {
        if (input.signal?.aborted) return yield* Effect.fail(aborted(input.signal))
        yield* check(input.cwd)

        const program = Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(yield* command(input.cwd, searchArgs(input)))

            // 260728 Karina 总量封顶。此前这里无条件 runCollect 全部命中：一个宽 pattern
            // 在大仓能把上百万个解析后的 match 对象（每条带最长 2000 字符的整行）堆进内存，
            // 而调用方转头就截断到 100 条。
            // 注意不能用 Stream.take 提前终止：下面还在等 handle.exitStatus，一旦不再读 stdout，
            // rg 会阻塞在写满的管道上永远不退出。所以照读不误，只是超过上限后不解析、不驻留。
            const cap = input.maxMatches ?? Number.POSITIVE_INFINITY
            const context = input.context ? new Map<string, Map<number, string>>() : undefined
            const items: Item[] = []
            let capped = false
            let oversized = false
            let byteLimit = false
            let remaining = input.budget?.totalBytes ?? Infinity
            const lines = input.budget
              ? records(handle.stdout, input.budget.recordBytes, () => {
                  oversized = true
                })
              : Stream.decodeText(handle.stdout).pipe(Stream.splitLines)

            const collect = Effect.all(
              [
                lines.pipe(
                  Stream.filter((line) => {
                    if (capped || byteLimit || !line.length) return false
                    if (!input.budget) return true
                    remaining -= Buffer.byteLength(line)
                    if (remaining < 0) byteLimit = true
                    return !byteLimit
                  }),
                  Stream.mapEffect(parse),
                  Stream.filter((item): item is Match => {
                    // An adjacent hit on another page is still an ordinary context line here.
                    if (context && (item.type === "context" || item.type === "match") && item.data.lines.text !== undefined) {
                      const file = clean(item.data.path.text)
                      const lines = context.get(file) ?? new Map<number, string>()
                      lines.set(item.data.line_number, item.data.lines.text)
                      context.set(file, lines)
                    }
                    return item.type === "match"
                  }),
                  Stream.runForEachArray((batch) =>
                    Effect.sync(() => {
                      for (const item of batch) {
                        if (items.length >= cap) {
                          capped = true
                          break
                        }
                        items.push(row(item.data))
                      }
                    }),
                  ),
                ),
                diagnostics(handle.stderr),
                handle.exitStatus,
              ],
              { concurrency: "unbounded" },
            )

            // Interrupt the readers and exit waiter together. Leaving the process scope
            // then reaps rg even if a slow volume never produced its first match.
            const duration = input.budget?.maxDurationMs
            const done = yield* (duration === undefined
              ? collect
              : collect.pipe(Effect.timeoutOrElse({ duration, orElse: () => Effect.succeed(undefined) })))
            const flags = {
              ...(context && { context }),
              capped,
              ...(oversized ? { oversized } : {}),
              ...(byteLimit ? { byteLimit } : {}),
            }
            if (!done) return { items, ...flags, partial: true, timedOut: true }
            const [, stderr, status] = done
            if (status._tag === "Signaled") return yield* Effect.fail(error("interrupted", status.signal))
            const code = status.code
            // Exit 2 can accompany usable matches. A budget can also hide every match.
            if (code === 2) {
              const diagnostic = scanDiagnostic(stderr, input)
              if (items.length || oversized || byteLimit || capped) return { items, ...flags, partial: true, diagnostic }
              return yield* Effect.fail(error(diagnostic, code))
            }
            if (code !== 0 && code !== 1) return yield* Effect.fail(error("", code))

            if (code === 0 && oversized && input.locateOversized && input.file?.length === 1 && !byteLimit && !capped) {
              const omitted = yield* locate(input, items).pipe(
                Effect.scoped,
                Effect.timeoutOrElse({ duration: 1500, orElse: () => Effect.void }),
                Effect.catch(() => Effect.void),
              )
              if (omitted) return { items, ...flags, partial: false, omitted }
            }
            return { items: code === 1 ? [] : items, ...flags, partial: false }
          }),
        )

        return yield* raceAbort(program, input.signal)
      })

      const tree: Interface["tree"] = Effect.fn("Ripgrep.tree")(function* (input: TreeInput) {
        log.info("tree", input)
        const list = Array.from(yield* files({ cwd: input.cwd, signal: input.signal }).pipe(Stream.runCollect))

        interface Node {
          name: string
          children: Map<string, Node>
        }

        function child(node: Node, name: string) {
          const item = node.children.get(name)
          if (item) return item
          const next = { name, children: new Map() }
          node.children.set(name, next)
          return next
        }

        function count(node: Node): number {
          return Array.from(node.children.values()).reduce((sum, child) => sum + 1 + count(child), 0)
        }

        const root: Node = { name: "", children: new Map() }
        for (const file of list) {
          if (file.includes(profileDirectory()) || file.includes(".redcode")) continue
          const parts = file.split(path.sep)
          if (parts.length < 2) continue
          let node = root
          for (const part of parts.slice(0, -1)) {
            node = child(node, part)
          }
        }

        const total = count(root)
        const limit = input.limit ?? total
        const lines: string[] = []
        const queue: Array<{ node: Node; path: string }> = Array.from(root.children.values())
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((node) => ({ node, path: node.name }))

        let used = 0
        for (let i = 0; i < queue.length && used < limit; i++) {
          const item = queue[i]
          lines.push(item.path)
          used++
          queue.push(
            ...Array.from(item.node.children.values())
              .sort((a, b) => a.name.localeCompare(b.name))
              .map((node) => ({ node, path: `${item.path}/${node.name}` })),
          )
        }

        if (total > used) lines.push(`[${total - used} truncated]`)
        return lines.join("\n")
      })

      return Service.of({ files, tree, search, ...(yield* FFF.make) })
    }),
  )

export const defaultLayer = layer.pipe(
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(AppFileSystem.defaultLayer),
  Layer.provide(CrossSpawnSpawner.defaultLayer),
)

export * as Ripgrep from "./ripgrep"
