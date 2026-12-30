import { Cause, Duration, Effect, Layer, Schedule, Schema, Context, Sink } from "effect"
import { createKeyedLock } from "@/util/keyed-lock"
import { ChildProcess } from "effect/process"
import { Git } from "@/git"
import { formatPatch, structuredPatch } from "diff"
import path from "path"
import { AppProcess } from "@redcode-ai/core/process"
import { Flock } from "@redcode-ai/core/util/flock"
import { InstanceState } from "@/effect/instance-state"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Hash } from "@redcode-ai/core/util/hash"
import { Config } from "@/config/config"
import { Global } from "@redcode-ai/core/global"
import * as Log from "@redcode-ai/core/util/log"
import { batchReader, MAX_DIFF_CHARS } from "./batch"
import { applyRewind, ignoredHash, RestoreError, type RewindPatch } from "./rewind"
export { RestoreError, type RewindPatch }
export { incomplete } from "./rewind"

export const Patch = Schema.Struct({
  hash: Schema.String,
  files: Schema.mutable(Schema.Array(Schema.String)),
  ignoredHash: Schema.optional(Schema.String),
})
export type Patch = typeof Patch.Type

export const FileDiff = Schema.Struct({
  // Optional because legacy/imported `summary_diffs` on disk may omit
  // file details and patch text. Required Schema rejected the whole
  // session response and broke session loading on Desktop.
  file: Schema.optional(Schema.String),
  patch: Schema.optional(Schema.String),
  additions: Schema.Finite,
  deletions: Schema.Finite,
  status: Schema.optional(Schema.Literals(["added", "deleted", "modified"])),
}).annotate({ identifier: "SnapshotFileDiff" })
export type FileDiff = typeof FileDiff.Type

// 260904 cc diffFull 的两次 git diff 此前不查退出码（同文件 diff()/diffCached() 都查，唯独它漏）。
// 快照是 write-tree 出来的游离 tree，cleanup 每小时 `gc --prune=7.days`，超过 7 天的 tree 大概率
// 已被清掉；此时 git 报 bad object、stdout 为空，diffFull 静默返回 []——上游 summarize 就把
// session 的 additions/deletions/files 抹成 0，这就是「恢复老会话统计全归零」的根因。
// 改成显式失败，让调用方分得清「这轮确实没改文件」和「快照没了」。
export class DiffError extends Schema.TaggedError<DiffError>()("SnapshotDiffError", {
  from: Schema.String,
  to: Schema.String,
  exitCode: Schema.NullOr(Schema.Number),
  signal: Schema.optional(Schema.String),
  timedOut: Schema.Boolean,
  stderr: Schema.String,
}) {}

const log = Log.create({ service: "snapshot" })
const prune = "7.days"
const limit = 2 * 1024 * 1024
const core = ["-c", "core.longpaths=true", "-c", "core.symlinks=true"]
const cfg = ["-c", "core.autocrlf=false", ...core]
const quote = [...cfg, "-c", "core.quotepath=false"]
const gitPath = (file: string) => path.sep === "\\" ? file.replaceAll("\\", "/") : file

type State = Omit<Interface, "init">

export interface Interface {
  readonly init: () => Effect.Effect<void>
  readonly enabled: () => Effect.Effect<boolean>
  readonly cleanup: () => Effect.Effect<void>
  readonly track: () => Effect.Effect<string | undefined>
  readonly patch: (hash: string) => Effect.Effect<Patch>
  /** step-finish 专用：一次 add() 同时出完成快照与相对 from 的补丁。见实现处的说明。 */
  readonly finish: (from: string | undefined) => Effect.Effect<{ hash: string | undefined; patch: Patch | undefined }>
  readonly revert: (patches: RewindPatch[]) => Effect.Effect<string | undefined, RestoreError>
  readonly diff: (hash: string) => Effect.Effect<string>
  readonly diffFull: (from: string, to: string) => Effect.Effect<FileDiff[], DiffError>
}

export class Service extends Context.Service<Service, Interface>()("@redcode/Snapshot") {}

export const layer: Layer.Layer<
  Service,
  never,
  AppFileSystem.Service | AppProcess.Service | Git.Service | Config.Service
> =
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const fs = yield* AppFileSystem.Service
      const appProcess = yield* AppProcess.Service
      const { command } = yield* Git.Service
      const config = yield* Config.Service
      const { withLock } = createKeyedLock<string>()

      const state = yield* InstanceState.make<State>(
        Effect.fn("Snapshot.state")(function* (ctx) {
          const state = {
            directory: ctx.directory,
            worktree: ctx.worktree,
            gitdir: path.join(Global.Path.data, "snapshot", ctx.project.id, Hash.fast(ctx.worktree)),
            vcs: ctx.project.vcs,
          }

          const args = (cmd: string[]) => ["--git-dir", state.gitdir, "--work-tree", state.worktree, ...cmd]

          // --git-dir alone does not override an inherited GIT_INDEX_FILE.
          // Use the same private index and filter-free config on capture and restore.
          const git: Git.Interface["command"] = (args, options) =>
            command(args, {
              ...options,
              env: {
                ...options?.env,
                GIT_INDEX_FILE: path.join(state.gitdir, "index"),
                // Git for Windows accepts /dev/null but rejects Node's \\.\nul.
                GIT_CONFIG_GLOBAL: "/dev/null",
                GIT_CONFIG_NOSYSTEM: "1",
                GIT_CONFIG_COUNT: "0",
                GIT_CONFIG_PARAMETERS: "",
              },
            })

          const feed = (list: string[]) => list.join("\0") + "\0"
          // 260624 Red 上游 bugfix: pathspec-from-file 场景加 :(top,literal) 前缀，子目录下路径相对 worktree root 解析
          const feedPathspec = (list: string[]) => list.map((p) => ":(top,literal)" + p).join("\0") + "\0"

          const ignore = Effect.fnUntraced(function* (files: string[]) {
            if (!files.length) return new Set<string>()
            const check = yield* command(
              [
                ...quote,
                "--git-dir",
                path.join(state.worktree, ".git"),
                "--work-tree",
                state.worktree,
                "check-ignore",
                "--no-index",
                "--stdin",
                "-z",
              ],
              {
                cwd: state.worktree,
                stdin: feed(files),
              },
            )
            if (check.code !== 0 && check.code !== 1) return new Set<string>()
            return new Set(check.text.split("\0").filter(Boolean))
          })

          const updateIndex = Effect.fnUntraced(function* (op: "add" | "rm", files: string[]) {
            if (!files.length) return true
            // Removing an entry by its exact index name does not resolve a
            // former parent directory that is now a symlink in the worktree.
            const command = op === "add"
              ? ["add", "--all", "--sparse", "--pathspec-from-file=-", "--pathspec-file-nul"]
              : ["update-index", "--force-remove", "-z", "--stdin"]
            const result = yield* git([...cfg, ...args(command)], {
              cwd: state.worktree,
              stdin: op === "add" ? feedPathspec(files) : feed(files),
            })
            if (result.code === 0) return true
            log.warn("failed to update snapshot index", { op, exitCode: result.code, stderr: result.stderr })
            return false
          })

          const exists = (file: string) => fs.exists(file).pipe(Effect.orDie)
          const read = (file: string) => fs.readFileString(file).pipe(Effect.catch(() => Effect.succeed("")))
          const indexAvailable = Effect.fnUntraced(function* (op: string) {
            if (!(yield* exists(path.join(state.gitdir, "index.lock")))) return true
            log.warn("snapshot index is locked — skipping op, session continues without snapshot", {
              op,
              gitdir: state.gitdir,
            })
            return false
          })
          // 260904 Red 进程内信号量之外再加跨进程目录锁，避免多个 RedCode 进程同时写同一快照。
          // 只恢复 Flock 自身的崩溃锁，不碰 Git 的 index.lock；决策见：
          // docs/notes/implemented/bug-fix/2026-09-04-isolated-subagent-startup.md
          const locked = <A, E, R>(fx: Effect.Effect<A, E, R>) =>
            Effect.scoped(
              Effect.gen(function* () {
                yield* Flock.effect(`snapshot:${state.gitdir}`)
                return yield* withLock(state.gitdir)(fx)
              }),
            )

          // 260907 Red 快照热路径改「有界等锁 + 降级」。病根:prompt 第 0 步的 track、每个
          // step 的 finish 此前与 restore/revert 共用 locked()，即 Flock 默认 5 分钟等待；
          // 另一进程持锁跑慢 git（临界区内串多个 120s 上限的子进程）时，本会话 prompt 被堵在
          // LLM 调用之前，用户侧表现为「等待响应中」直至实例死亡（260907 实测 94s 无任何
          // LLM 日志、无报错）。决策与备选与否决理由：docs/notes/implemented/bug-fix/2026-09-07-snapshot-lock-bounded-degrade.md
          const BUSY_WAIT_MS = 10_000
          const lockedSkip = <A, E, R>(op: string, fx: Effect.Effect<A, E, R>): Effect.Effect<A | undefined, E, R> =>
            Effect.scoped(
              Effect.gen(function* () {
                const deadline = performance.now() + BUSY_WAIT_MS
                let delay = 100
                while (true) {
                  // 单次尝试不可中断（同 Flock.effect：中途打断会留下建好却无人持有的锁目录，
                  // heartbeat 一直刷导致 stale 永不触发）；退避 sleep 可中断。
                  const lease = yield* Effect.uninterruptible(
                    Effect.promise(() => Flock.tryAcquire(`snapshot:${state.gitdir}`)),
                  )
                  if (lease) {
                    yield* Effect.addFinalizer(() =>
                      Effect.promise(() => lease.release().catch(() => undefined)).pipe(
                        Effect.withSpan("Flock.release"),
                      ),
                    )
                    return yield* withLock(state.gitdir)(fx)
                  }
                  if (performance.now() >= deadline) {
                    log.warn("snapshot lock busy — skipping op, session continues without snapshot this step", {
                      op,
                      gitdir: state.gitdir,
                      waitedMs: BUSY_WAIT_MS,
                    })
                    return undefined
                  }
                  const ms = Math.min(2_000, delay)
                  yield* Effect.sleep(Duration.millis(ms))
                  delay = Math.floor(delay * 1.7)
                }
              }),
            )

          const enabled = Effect.fnUntraced(function* () {
            if (state.vcs !== "git") return false
            return (yield* config.get()).snapshot !== false
          })

          const excludes = Effect.fnUntraced(function* () {
            const result = yield* command(["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], {
              cwd: state.worktree,
            })
            const file = result.text.trim()
            if (!file) return
            if (!(yield* exists(file))) return
            return file
          })

          const sync = Effect.fnUntraced(function* (source: string, list: string[] = []) {
            const target = path.join(state.gitdir, "info", "exclude")
            const text = [
              source,
              ...list.map((item) => `/${item.replaceAll("\\", "/")}`),
            ]
              .filter(Boolean)
              .join("\n")
            yield* fs.ensureDir(path.join(state.gitdir, "info")).pipe(Effect.orDie)
            yield* fs.writeFileString(target, text ? `${text}\n` : "").pipe(Effect.orDie)
          })

          const add = Effect.fnUntraced(function* () {
            // Read the worktree's exclude file once per locked scan. Never
            // reuse it on a subsequent scan or in another worktree.
            const exclude = yield* excludes()
            const source = exclude ? (yield* read(exclude)).trimEnd() : ""
            yield* sync(source)
            // .gitattributes can otherwise normalize CRLF or re-encode a file
            // even with autocrlf disabled. This file belongs to the private index.
            const attributes = path.join(state.gitdir, "info", "attributes")
            if (!(yield* exists(attributes))) {
              yield* fs.writeFileString(attributes, "* -text -filter -ident -working-tree-encoding !eol\n").pipe(Effect.orDie)
            }
            // Scope the scan to the selected directory but use worktree-relative
            // names for both lists, check-ignore and private index updates.
            const [diff, other] = yield* Effect.all(
              [
                git([...quote, ...args(["diff-files", "--no-renames", "--name-status", "-z", "--", "."])], {
                  cwd: state.directory,
                }),
                git([...quote, ...args(["ls-files", "--others", "--exclude-standard", "--full-name", "-z", "--", "."])], {
                  cwd: state.directory,
                }),
              ],
              { concurrency: 2 },
            )
            if (diff.code !== 0 || other.code !== 0 || diff.truncated || other.truncated) {
              log.warn("failed to list snapshot files", {
                diffCode: diff.code,
                diffStderr: diff.stderr,
                otherCode: other.code,
                otherStderr: other.stderr,
              })
              return false
            }

            // Deleted names are index-only. Passing them to check-ignore or
            // git add would try to traverse a replaced parent through the worktree.
            const entries = diff.text.split("\0")
            const deleted: string[] = []
            const tracked: string[] = []
            for (let i = 0; i + 1 < entries.length; i += 2) {
              if (entries[i] === "D") deleted.push(entries[i + 1])
              else tracked.push(entries[i + 1])
            }
            const untracked = other.text.split("\0").filter(Boolean)
            const all = Array.from(new Set([...tracked, ...untracked]))
            if (!all.length && !deleted.length) return true

            // Resolve source-repo ignore rules against the exact candidate set.
            // --no-index keeps this pattern-based even when a path is already tracked.
            const ignored = yield* ignore(all)

            // Remove newly-ignored files from snapshot index to prevent re-adding
            if (ignored.size) log.info("removing gitignored files from snapshot", { count: ignored.size })
            if (!(yield* updateIndex("rm", [...deleted, ...ignored]))) return false

            const allow = all.filter((item) => !ignored.has(item))
            if (!allow.length) return true

            // 大小上限只适用于快照首次收录的文件。已跟踪文件的修改和删除始终进入快照。
            const large = yield* Effect.forEach(
              untracked.filter((item) => !ignored.has(item)),
              (item) => fs.stat(path.join(state.worktree, item)).pipe(
                Effect.map((stat) => stat.type === "File" && stat.size > limit ? item : undefined),
                Effect.orElseSucceed(() => undefined),
              ),
              { concurrency: 8 },
            )
            const block = new Set(large.filter((item): item is string => item !== undefined))
            if (block.size) yield* sync(source, Array.from(block))
            // Stage only the allowed candidate paths so snapshot updates stay scoped.
            return yield* updateIndex("add", allow.filter((item) => !block.has(item)))
          })

          const cleanup = Effect.fnUntraced(function* () {
            return yield* lockedSkip(
              "cleanup",
              Effect.gen(function* () {
                if (!(yield* enabled())) return
                if (!(yield* exists(state.gitdir))) return
                const result = yield* git(args(["gc", `--prune=${prune}`]), { cwd: state.directory })
                if (result.code !== 0) {
                  log.warn("cleanup failed", {
                    exitCode: result.code,
                    stderr: result.stderr,
                  })
                  return
                }
                log.info("cleanup", { prune })
              }),
            )
          })

          /** 首次使用时建快照仓；已存在则只多一次 exists 检查。 */
          const ensureRepo = Effect.fnUntraced(function* () {
            const existed = yield* exists(state.gitdir)
            yield* fs.ensureDir(state.gitdir).pipe(Effect.orDie)
            if (existed) return
            yield* git(["init"], {
              env: { GIT_DIR: state.gitdir, GIT_WORK_TREE: state.worktree },
            })
            yield* git(["--git-dir", state.gitdir, "config", "core.autocrlf", "false"])
            yield* git(["--git-dir", state.gitdir, "config", "core.longpaths", "true"])
            yield* git(["--git-dir", state.gitdir, "config", "core.symlinks", "true"])
            yield* git(["--git-dir", state.gitdir, "config", "core.fsmonitor", "false"])
            log.info("initialized")
          })

          /** 把当前索引写成 tree 对象。**调用前索引必须已被 add() 刷新过。** */
          const writeTree = Effect.fnUntraced(function* () {
            const result = yield* git(args(["write-tree"]), { cwd: state.directory })
            const hash = result.text.trim()
            if (result.code !== 0 || !hash) {
              log.warn("failed to write snapshot tree", { exitCode: result.code, stderr: result.stderr })
              return
            }
            log.info("tracking", { hash, cwd: state.directory, git: state.gitdir })
            return hash
          })

          /** 相对某棵 tree 的改动文件，已滤掉源仓 gitignore 命中的。**索引须已刷新。** */
          const diffCached = Effect.fnUntraced(function* (hash: string) {
            // 按原路径回滚需要同时记录重命名前后的文件，且不能裁掉文件名里的空白。
            const result = yield* git(
              [...cfg, ...args(["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", hash, "--", "."])],
              { cwd: state.directory },
            )
            if (result.code !== 0 || result.truncated) {
              log.warn("failed to get diff", { hash, exitCode: result.code })
              return { hash, files: [] as string[] }
            }
            const files = result.text.split("\0").filter(Boolean)

            // Hide ignored-file removals from the user-facing patch output.
            const ignored = yield* ignore(files)

            return {
              hash,
              ...(ignored.size ? { ignoredHash: ignoredHash([...ignored]) } : {}),
              files: files
                .filter((item) => !ignored.has(item))
                .map((x) => gitPath(path.join(state.worktree, x))),
            }
          })

          const track = Effect.fnUntraced(function* () {
            if (!(yield* enabled())) return
            // 260907 Red enabled 判断移到锁外：禁用时不再碰锁；锁忙时返回 undefined（与「快照禁用」
            // 同一形态，processor 既有的降级路径直接复用），绝不阻塞 prompt。
            return yield* lockedSkip(
              "track",
              Effect.gen(function* () {
                if (!(yield* indexAvailable("track"))) return
                yield* ensureRepo()
                if (!(yield* add())) return
                return yield* writeTree()
              }),
            )
          })

          /**
           * step-finish 专用：一次 `add()` 同时产出「完成快照」与「相对 from 的补丁」。
           *
           * 260903 cc 原先这里是 `track()` 紧接着 `patch(ctx.snapshot)` 两次独立调用，
           * 而两者各自都跑一遍 `add()` —— 那是一个 step 里最贵的一段（sync + diff-files +
           * ls-files + check-ignore + 逐文件 stat + git add，Windows 上每个 git 进程 30ms 起步）。
           * 两次调用之间只有内存记账与写会话库（会话库在 ~/.redcode/data，不在被跟踪的工作树里），
           * **工作树一个字节都没变**，所以第二遍 add() 纯属白跑。
           *
           * 合进同一个 locked 块还顺带堵一个隐患：原先两次调用之间锁是放开的，中间若有别的
           * fiber 动了索引，patch 算的就不是刚 write-tree 出来的那棵树。
           *
           * 中断收尾同样需要结束 tree，以便撤销前核对实际盘面。
           */
          const finish = Effect.fnUntraced(function* (from: string | undefined) {
            if (!(yield* enabled())) return { hash: undefined, patch: undefined }
            // 260907 Red 锁忙时降级为空结果：丢这一 step 的 diff 统计，会话照常继续。
            const out = yield* lockedSkip(
              "finish",
              Effect.gen(function* () {
                if (!(yield* indexAvailable("finish"))) return
                yield* ensureRepo()
                if (!(yield* add())) return
                const hash = yield* writeTree()
                if (!hash) return
                if (from === undefined) return { hash, patch: undefined }
                if (hash === from) return { hash, patch: { hash, files: [] } }
                return { hash, patch: yield* diffCached(from) }
              }),
            )
            return out ?? { hash: undefined, patch: undefined }
          })

          const patch = Effect.fnUntraced(function* (hash: string) {
            // 260907 Red 锁忙时降级为空 files，与 diffCached 失败时的既有降级同形态。
            const out = yield* lockedSkip(
              "patch",
              Effect.gen(function* () {
                if (!(yield* indexAvailable("patch"))) return
                if (!(yield* add())) return
                return yield* diffCached(hash)
              }),
            )
            return out ?? { hash, files: [] as string[] }
          })

          const revert = Effect.fnUntraced(function* (patches: RewindPatch[]) {
            if (!patches.some((p) => p.files.length || p.expected !== undefined)) return yield* track()
            if (!(yield* enabled())) return yield* new RestoreError({ message: "File snapshots are disabled." })
            return yield* locked(
              Effect.gen(function* () {
                const current = (yield* indexAvailable("revert")) && (yield* add()) && (yield* writeTree())
                if (!current) return yield* new RestoreError({ message: "Cannot save the current worktree before restoring." })
                yield* applyRewind(git, state, current, patches)
                return current
              }),
            )
          })

          const diff = Effect.fnUntraced(function* (hash: string) {
            return yield* locked(
              Effect.gen(function* () {
                yield* add()
                const result = yield* git([...quote, ...args(["diff", "--cached", "--no-ext-diff", "--no-textconv", hash, "--", "."])], {
                  cwd: state.worktree,
                })
                if (result.code !== 0) {
                  log.warn("failed to get diff", {
                    hash,
                    exitCode: result.code,
                    stderr: result.stderr,
                  })
                  return ""
                }
                return result.text.trim()
              }),
            )
          })

          const diffFull = Effect.fnUntraced(function* (from: string, to: string) {
            return yield* locked(
              Effect.gen(function* () {
                type Row = {
                  file: string
                  status: "added" | "deleted" | "modified"
                  binary: boolean
                  additions: number
                  deletions: number
                }

                type Ref = {
                  file: string
                  side: "before" | "after"
                  ref: string
                }

                const show = Effect.fnUntraced(function* (row: Row) {
                  if (row.binary) return ["", ""]
                  if (row.status === "added") {
                    return [
                      "",
                      yield* git([...cfg, ...args(["show", `${to}:${row.file}`])]).pipe(
                        Effect.map((item) => item.text),
                      ),
                    ]
                  }
                  if (row.status === "deleted") {
                    return [
                      yield* git([...cfg, ...args(["show", `${from}:${row.file}`])]).pipe(
                        Effect.map((item) => item.text),
                      ),
                      "",
                    ]
                  }
                  return yield* Effect.all(
                    [
                      git([...cfg, ...args(["show", `${from}:${row.file}`])]).pipe(Effect.map((item) => item.text)),
                      git([...cfg, ...args(["show", `${to}:${row.file}`])]).pipe(Effect.map((item) => item.text)),
                    ],
                    { concurrency: 2 },
                  )
                })

                const load = Effect.fnUntraced(
                  function* (rows: Row[]) {
                    const refs = rows.flatMap((row) => {
                      // cat-file 的旧版协议按换行分隔请求，特殊路径单独走原来的 git show。
                      if (row.binary || row.file.includes("\n")) return []
                      if (row.status === "added")
                        return [{ file: row.file, side: "after", ref: `${to}:${row.file}` } satisfies Ref]
                      if (row.status === "deleted") {
                        return [{ file: row.file, side: "before", ref: `${from}:${row.file}` } satisfies Ref]
                      }
                      return [
                        { file: row.file, side: "before", ref: `${from}:${row.file}` } satisfies Ref,
                        { file: row.file, side: "after", ref: `${to}:${row.file}` } satisfies Ref,
                      ]
                    })
                    if (!refs.length) return new Map<string, [string, string]>()
                    const reader = batchReader(refs)
                    // 在 AppProcess 拼接 stdout 前逐块消费，保留原来的超时和 stderr 诊断。
                    const stdout = Sink.forEach((chunk: Uint8Array) => Effect.sync(() => reader.write(chunk))).pipe(
                      Sink.as(new Uint8Array()),
                    )
                    const batch = yield* appProcess.run(
                      ChildProcess.make("git", [...cfg, ...args(["cat-file", "--batch"])], {
                        stdout,
                        cwd: state.directory,
                        extendEnv: true,
                      }),
                      { stdin: refs.map((item) => item.ref).join("\n") + "\n", timeout: Git.LOCAL_TIMEOUT },
                    )
                    if (batch.exitCode !== 0) {
                      log.info("git cat-file --batch failed during snapshot diff, falling back to per-file git show", {
                        stderr: batch.stderr.toString("utf8"),
                        refs: refs.length,
                      })
                      return
                    }
                    const files = reader.result()
                    if (!files) log.info("malformed git cat-file batch, falling back to git show", { refs: refs.length })
                    return files
                  },
                  Effect.scoped,
                  Effect.catch(() => Effect.succeed(undefined)),
                )

                const result: FileDiff[] = []
                const status = new Map<string, "added" | "deleted" | "modified">()

                const diffFields = Effect.fnUntraced(function* (step: "name-status" | "numstat") {
                  const response = yield* git(
                    [...cfg, ...args(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", `--${step}`, "-z", from, to, "--", "."])],
                    { cwd: state.directory },
                  )
                  if (response.code === 0) return response.text.split("\0")
                  const failure = {
                    from, to, exitCode: response.code, signal: response.signal, timedOut: response.timedOut, stderr: response.stderr,
                  }
                  log.warn("diffFull failed", { step, ...failure })
                  return yield* new DiffError(failure)
                })

                const fields = yield* diffFields("name-status")
                for (let i = 0; i + 1 < fields.length; i += 2) {
                  const code = fields[i]
                  const file = fields[i + 1]
                  if (!code || !file) continue
                  status.set(file, code.startsWith("A") ? "added" : code.startsWith("D") ? "deleted" : "modified")
                }

                const rows = (yield* diffFields("numstat"))
                  .filter(Boolean)
                  .flatMap((line) => {
                    const [adds, dels, ...name] = line.split("\t")
                    const file = name.join("\t")
                    if (!file) return []
                    const binary = adds === "-" && dels === "-"
                    const additions = binary ? 0 : parseInt(adds)
                    const deletions = binary ? 0 : parseInt(dels)
                    return [
                      {
                        file,
                        status: status.get(file) ?? "modified",
                        binary,
                        additions: Number.isFinite(additions) ? additions : 0,
                        deletions: Number.isFinite(deletions) ? deletions : 0,
                      } satisfies Row,
                    ]
                  })

                // Hide ignored-file removals from the user-facing diff output.
                const ignored = yield* ignore(rows.map((r) => r.file))
                if (ignored.size > 0) {
                  const filtered = rows.filter((r) => !ignored.has(r.file))
                  rows.length = 0
                  rows.push(...filtered)
                }

                const step = 100
                // 260709 Red 防 Myers diff 爆炸：大文件跳过全量 patch（add/del 计数仍来自 git numstat），
                // 小文件也加 timeout 兜底，避免病态编辑距离冻死事件循环（采样分析器实测此处曾卡 59s）。
                const DIFF_TIMEOUT_MS = 2000
                const patch = (file: string, before: string, after: string) => {
                  if (before.length + after.length > MAX_DIFF_CHARS) return ""
                  const sp = structuredPatch(file, file, before, after, "", "", {
                    context: Number.MAX_SAFE_INTEGER,
                    timeout: DIFF_TIMEOUT_MS,
                  })
                  return sp ? formatPatch(sp) : ""
                }

                for (let i = 0; i < rows.length; i += step) {
                  const run = rows.slice(i, i + step)
                  const text = yield* load(run)

                  for (const row of run) {
                    const pair = text && !row.file.includes("\n") ? text.get(row.file) : yield* show(row)
                    result.push({
                      file: row.file,
                      patch: !row.binary && pair ? patch(row.file, pair[0], pair[1]) : "",
                      additions: row.additions,
                      deletions: row.deletions,
                      status: row.status,
                    })
                  }
                }

                return result
              }),
            )
          })

          yield* cleanup().pipe(
            Effect.catchCause((cause) => {
              log.error("cleanup loop failed", { cause: Cause.pretty(cause) })
              return Effect.void
            }),
            Effect.repeat(Schedule.spaced(Duration.hours(1))),
            Effect.delay(Duration.minutes(1)),
            Effect.forkScoped,
          )

          return { enabled, cleanup, track, patch, finish, revert, diff, diffFull }
        }),
      )

      return Service.of({
        init: Effect.fn("Snapshot.init")(function* () {
          yield* InstanceState.get(state)
        }),
        enabled: Effect.fn("Snapshot.enabled")(function* () {
          return yield* InstanceState.useEffect(state, (s) => s.enabled())
        }),
        cleanup: Effect.fn("Snapshot.cleanup")(function* () {
          return yield* InstanceState.useEffect(state, (s) => s.cleanup())
        }),
        track: Effect.fn("Snapshot.track")(function* () {
          return yield* InstanceState.useEffect(state, (s) => s.track())
        }),
        patch: Effect.fn("Snapshot.patch")(function* (hash: string) {
          return yield* InstanceState.useEffect(state, (s) => s.patch(hash))
        }),
        finish: Effect.fn("Snapshot.finish")(function* (from: string | undefined) {
          return yield* InstanceState.useEffect(state, (s) => s.finish(from))
        }),
        revert: Effect.fn("Snapshot.revert")(function* (patches: RewindPatch[]) {
          return yield* InstanceState.useEffect(state, (s) => s.revert(patches))
        }),
        diff: Effect.fn("Snapshot.diff")(function* (hash: string) {
          return yield* InstanceState.useEffect(state, (s) => s.diff(hash))
        }),
        diffFull: Effect.fn("Snapshot.diffFull")(function* (from: string, to: string) {
          return yield* InstanceState.useEffect(state, (s) => s.diffFull(from, to))
        }),
      })
    }),
  )

export const defaultLayer = layer.pipe(
  Layer.provide(AppProcess.defaultLayer),
  Layer.provide(Git.defaultLayer),
  Layer.provide(AppFileSystem.defaultLayer),
  Layer.provide(Config.defaultLayer),
)

export * as Snapshot from "."
