import { Effect, Layer, Context, Schema, Stream, Scope } from "effect"
import { formatPatch, structuredPatch } from "diff"
import path from "node:path"
import { Bus } from "@/bus"
import { BusEvent } from "@/bus/bus-event"
import { InstanceState } from "@/effect/instance-state"
import { FileWatcher } from "@/file/watcher"
import { sharedReads } from "./git-reads"
import { Git } from "@/git"
import * as Log from "@redcode-ai/core/util/log"

const log = Log.create({ service: "vcs" })
const PATCH_CONTEXT_LINES = 2_147_483_647
const MAX_PATCH_BYTES = 10_000_000
const MAX_TOTAL_PATCH_BYTES = 10_000_000

// 260901 Red 未跟踪文件要逐文件起 git 子进程（stat+patch ≈95ms/个，实测 300 个 28s）。
// 批量落素材时上百个未跟踪文件会把 sidecar 拖到无响应，故设预算，超出的只给空统计与空补丁
const MAX_UNTRACKED_FILE_PROCESSES = 60

const emptyPatch = (file: string) => formatPatch(structuredPatch(file, file, "", "", "", "", { context: 0 }))

const nums = (list: Git.Stat[]) =>
  new Map(list.map((item) => [item.file, { additions: item.additions, deletions: item.deletions }] as const))

const merge = (...lists: Git.Item[][]) => {
  const out = new Map<string, Git.Item>()
  lists.flat().forEach((item) => {
    if (!out.has(item.file)) out.set(item.file, item)
  })
  return [...out.values()]
}

const emptyBatch = () => ({ patches: new Map<string, string>(), capped: false })

const parseQuotedPath = (value: string) => {
  let out = ""
  for (let idx = 1; idx < value.length; idx++) {
    const char = value[idx]
    if (char === '"') return { value: out, end: idx + 1 }
    if (char !== "\\") {
      out += char
      continue
    }

    const next = value[++idx]
    if (next === "t") out += "\t"
    else if (next === "n") out += "\n"
    else if (next === "r") out += "\r"
    else if (next === '"' || next === "\\") out += next
    else out += next ?? ""
  }
}

const parsePathToken = (value: string) => {
  if (!value.startsWith('"')) return value.split("\t")[0]
  return parseQuotedPath(value)?.value ?? value
}

const fileFromDiffPath = (value: string | undefined) => {
  if (!value || value === "/dev/null") return
  const file = parsePathToken(value)
  if (file.startsWith("a/") || file.startsWith("b/")) return file.slice(2)
  return file
}

const fileFromGitHeader = (header: string) => {
  if (header.startsWith('"')) {
    const first = parseQuotedPath(header)
    const second = first ? header.slice(first.end).trimStart() : undefined
    if (!second) return
    if (!second.startsWith('"')) return fileFromDiffPath(second)
    return fileFromDiffPath(parseQuotedPath(second)?.value)
  }

  const separator = header.indexOf(" b/")
  if (separator === -1) return
  return fileFromDiffPath(header.slice(separator + 1))
}

const fileFromPatchChunk = (chunk: string) => {
  const next = /^\+\+\+ (.+)$/m.exec(chunk)?.[1]
  const before = /^--- (.+)$/m.exec(chunk)?.[1]
  const file = fileFromDiffPath(next) ?? fileFromDiffPath(before)
  if (file) return file

  const header = /^diff --git (.+)$/m.exec(chunk)?.[1]
  return fileFromGitHeader(header ?? "")
}

const splitGitPatch = (patch: Git.Patch) => {
  const starts = [...patch.text.matchAll(/(?:^|\n)diff --git /g)].map((match) =>
    match[0].startsWith("\n") ? match.index + 1 : match.index,
  )
  const chunks = starts.map((start, index) => patch.text.slice(start, starts[index + 1] ?? patch.text.length))
  if (!patch.truncated) return chunks
  return chunks.slice(0, -1)
}

const collectPatches = (patch: Git.Patch, into: Map<string, string>) => {
  for (const chunk of splitGitPatch(patch)) {
    const file = fileFromPatchChunk(chunk)
    if (file) into.set(file, (into.get(file) ?? "") + chunk)
  }
  return patch.truncated
}

const batchPatches = Effect.fnUntraced(function* (git: Git.Interface, cwd: string, ref: string, list: Git.Item[]) {
  if (list.length === 0) return emptyBatch()

  const untracked = list.filter((item) => item.code === "??").map((item) => item.file)
  const trackedCount = list.length - untracked.length
  const [tracked, staged, untrackedPatch] = yield* Effect.all(
    [
      git.patchAll(cwd, ref, { context: PATCH_CONTEXT_LINES, maxOutputBytes: MAX_TOTAL_PATCH_BYTES }),
      // 261203 Karina index 与工作树合并取：暂存后又改回 HEAD 的文件只在 --cached 里有内容。
      trackedCount > 0
        ? git.patchAll(cwd, ref, { context: PATCH_CONTEXT_LINES, maxOutputBytes: MAX_TOTAL_PATCH_BYTES, staged: true })
        : Effect.succeed(undefined),
      untracked.length > 0
        ? git.patchUntrackedBatch(cwd, untracked, {
            context: PATCH_CONTEXT_LINES,
            maxOutputBytes: MAX_TOTAL_PATCH_BYTES,
          })
        : Effect.succeed(undefined),
    ],
    { concurrency: 3 },
  )
  if (tracked.truncated) log.warn("batched patch exceeded byte limit", { max: MAX_TOTAL_PATCH_BYTES })
  if (staged?.truncated) log.warn("batched staged patch exceeded byte limit", { max: MAX_TOTAL_PATCH_BYTES })
  if (untrackedPatch?.truncated)
    log.warn("batched untracked patch exceeded byte limit", { max: MAX_TOTAL_PATCH_BYTES })
  if (untracked.length > 0 && !untrackedPatch)
    log.warn("batched untracked patch unavailable, falling back", { files: untracked.length })

  const patches = new Map<string, string>()
  const trackedCapped = collectPatches(tracked, patches)
  // 工作树侧已有的文件不再叠加：同一文件两份 diff 拼在一起会让读者以为改了两处。
  const stagedPatches = new Map<string, string>()
  const stagedCapped = staged ? collectPatches(staged, stagedPatches) : false
  for (const [file, patch] of stagedPatches) if (!patches.has(file)) patches.set(file, patch)
  const untrackedCapped = untrackedPatch ? collectPatches(untrackedPatch, patches) : false
  return { patches, capped: trackedCapped || stagedCapped || untrackedCapped }
})

const nativePatch = Effect.fnUntraced(function* (
  git: Git.Interface,
  cwd: string,
  ref: string | undefined,
  item: Git.Item,
) {
  const result =
    item.code === "??" || !ref
      ? yield* git.patchUntracked(cwd, item.file, { context: PATCH_CONTEXT_LINES, maxOutputBytes: MAX_PATCH_BYTES })
      : yield* git.patch(cwd, ref, item.file, { context: PATCH_CONTEXT_LINES, maxOutputBytes: MAX_PATCH_BYTES })
  if (!result.truncated && result.text) return result.text

  if (result.truncated) log.warn("patch exceeded byte limit", { file: item.file, max: MAX_PATCH_BYTES })
  // 261203 Karina 工作树已还原、index 仍有改动时 git diff HEAD 为空，但 commit 交的是暂存内容。
  // 只在未截断的空结果上回退，截断说明预算已用尽，再试一次只会重复花钱。
  if (!result.truncated && item.code !== "??" && ref) {
    const staged = yield* git.patch(cwd, ref, item.file, {
      context: PATCH_CONTEXT_LINES,
      maxOutputBytes: MAX_PATCH_BYTES,
      staged: true,
    })
    if (!staged.truncated && staged.text) return staged.text
    if (staged.truncated) log.warn("staged patch exceeded byte limit", { file: item.file, max: MAX_PATCH_BYTES })
  }
  return emptyPatch(item.file)
})

const totalPatch = (file: string, patch: string, total: number) => {
  if (total + Buffer.byteLength(patch) <= MAX_TOTAL_PATCH_BYTES) return { patch, capped: false }
  log.warn("total patch budget exceeded", { file, max: MAX_TOTAL_PATCH_BYTES })
  return { patch: emptyPatch(file), capped: true }
}

const patchForItem = Effect.fnUntraced(function* (
  git: Git.Interface,
  cwd: string,
  ref: string | undefined,
  item: Git.Item,
  batch: { patches: Map<string, string>; capped: boolean },
  capped: boolean,
) {
  if (capped) return emptyPatch(item.file)

  const batched = batch.patches.get(item.file)
  if (batched !== undefined) return batched
  if (item.code !== "??" && batch.capped) return emptyPatch(item.file)
  return yield* nativePatch(git, cwd, ref, item)
})

const files = Effect.fnUntraced(function* (
  git: Git.Interface,
  cwd: string,
  ref: string | undefined,
  list: Git.Item[],
  map: Map<string, { additions: number; deletions: number }>,
  batch: { patches: Map<string, string>; capped: boolean },
) {
  const next: FileDiff[] = []
  let total = 0
  let capped = false
  let untracked = 0

  for (const item of list.toSorted((a, b) => a.file.localeCompare(b.file))) {
    const added = item.status === "added"
    // 批量补丁已命中的未跟踪文件不再消耗逐文件进程预算；未命中时才回退计数。
    const budgeted = batch.patches.has(item.file) || !added || untracked++ < MAX_UNTRACKED_FILE_PROCESSES
    const stat = budgeted
      ? (map.get(item.file) ?? (added ? yield* git.statUntracked(cwd, item.file) : undefined))
      : undefined
    const patch = budgeted ? yield* patchForItem(git, cwd, ref, item, batch, capped) : emptyPatch(item.file)
    const result: { patch: string; capped: boolean } = capped
      ? { patch, capped: true }
      : totalPatch(item.file, patch, total)
    capped = capped || result.capped
    if (!capped) {
      total += Buffer.byteLength(result.patch)
      capped = total >= MAX_TOTAL_PATCH_BYTES
    }
    next.push({
      file: item.file,
      patch: result.patch,
      additions: stat?.additions ?? 0,
      deletions: stat?.deletions ?? 0,
      status: item.status,
    })
  }

  return next
})

const changesAgainstRef = Effect.fnUntraced(function* (git: Git.Interface, cwd: string, ref: string, file?: string) {
  const [list, stats, extra] = yield* Effect.all(
    [git.diff(cwd, ref, file), git.stats(cwd, ref, { file }), git.status(cwd, file)],
    {
      concurrency: 3,
    },
  )
  // 261203 Karina merge 先出现者优先：list 里的项保留 diff 的 name-status code；
  // status 里有、diff 里没有的项才补进来（未跟踪文件，以及暂存后又改回 HEAD 的文件）。
  const merged = merge(list, extra)
  const map = nums(stats)
  // git diff HEAD 的 numstat 看不到 index-only 改动，只给补进来的文件查一次暂存统计。
  if (merged.some((item) => item.code !== "??" && !map.has(item.file))) {
    for (const [name, value] of nums(yield* git.stats(cwd, ref, { staged: true, file }))) {
      if (!map.has(name)) map.set(name, value)
    }
  }
  return { list: merged, stats: map }
})

type DiffOptions = { patch?: boolean; file?: string }

const track = Effect.fnUntraced(function* (
  git: Git.Interface,
  cwd: string,
  ref: string | undefined,
  options?: DiffOptions,
) {
  const { list, stats } = ref
    ? yield* changesAgainstRef(git, cwd, ref, options?.file)
    : { list: yield* git.status(cwd, options?.file), stats: nums([]) }

  if (options?.patch !== false && options?.file === undefined) {
    const batch = ref ? yield* batchPatches(git, cwd, ref, list) : emptyBatch()
    return yield* files(git, cwd, ref, list, stats, batch)
  }

  const selected = options.file
  // Git receives a literal pathspec; only an exact returned file may reach patch or stat.
  const items =
    selected === undefined
      ? list.toSorted((a, b) => a.file.localeCompare(b.file))
      : list.filter((item) => item.file === selected)
  let untracked = 0
  return yield* Effect.forEach(items, (item) =>
    Effect.gen(function* () {
      const stat =
        stats.get(item.file) ??
        (item.status === "added" && (selected !== undefined || untracked++ < MAX_UNTRACKED_FILE_PROCESSES)
          ? yield* git.statUntracked(cwd, item.file)
          : undefined)
      return {
        file: item.file,
        additions: stat?.additions ?? 0,
        deletions: stat?.deletions ?? 0,
        status: item.status,
        ...(options.patch === false ? {} : { patch: yield* nativePatch(git, cwd, ref, item) }),
      } satisfies FileDiff
    }),
  )
})

export const Mode = Schema.Literals(["git", "branch"])
export type Mode = Schema.Schema.Type<typeof Mode>

export const Event = {
  BranchUpdated: BusEvent.define(
    "vcs.branch.updated",
    Schema.Struct({
      branch: Schema.optional(Schema.String),
    }),
  ),
}

export const Info = Schema.Struct({
  branch: Schema.optional(Schema.String),
  default_branch: Schema.optional(Schema.String),
}).annotate({ identifier: "VcsInfo" })
export type Info = Schema.Schema.Type<typeof Info>

export const FileDiff = Schema.Struct({
  file: Schema.String,
  // Mirrors Snapshot.FileDiff (see #26574). The current producer always
  // populates patch, but loosening matches the sibling schema so a
  // future code path that omits it can't crash /instance/vcs/diff.
  patch: Schema.optional(Schema.String),
  additions: Schema.Finite,
  deletions: Schema.Finite,
  status: Schema.optional(Schema.Literals(["added", "deleted", "modified"])),
}).annotate({ identifier: "VcsFileDiff" })
export type FileDiff = Schema.Schema.Type<typeof FileDiff>

export const FileStatus = Schema.Struct({
  file: Schema.String,
  additions: Schema.Finite,
  deletions: Schema.Finite,
  status: Schema.Literals(["added", "deleted", "modified"]),
}).annotate({ identifier: "VcsFileStatus" })
export type FileStatus = Schema.Schema.Type<typeof FileStatus>

export const ApplyInput = Schema.Struct({
  patch: Schema.String,
})
export type ApplyInput = Schema.Schema.Type<typeof ApplyInput>

export const ApplyResult = Schema.Struct({
  applied: Schema.Boolean,
})
export type ApplyResult = Schema.Schema.Type<typeof ApplyResult>

export class PatchApplyError extends Schema.TaggedError<PatchApplyError>()("VcsPatchApplyError", {
  message: Schema.String,
  reason: Schema.Literals(["non-git", "not-clean"]),
}) {}

export interface Interface {
  readonly init: () => Effect.Effect<void>
  readonly branch: () => Effect.Effect<string | undefined>
  readonly defaultBranch: () => Effect.Effect<string | undefined>
  readonly status: () => Effect.Effect<FileStatus[]>
  readonly diff: (mode: Mode, options?: DiffOptions) => Effect.Effect<FileDiff[]>
  readonly diffRaw: () => Effect.Effect<string>
  readonly apply: (input: ApplyInput) => Effect.Effect<ApplyResult, PatchApplyError>
}

interface State {
  current: string | undefined
  root: Git.Base | undefined
}

export class Service extends Context.Service<Service, Interface>()("@redcode/Vcs") {}

export const layer: Layer.Layer<Service, never, Git.Service | Bus.Service> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const source = yield* Git.Service
    const bus = yield* Bus.Service
    const scope = yield* Scope.Scope
    const { git, invalidate } = sharedReads(source, scope)

    const state = yield* InstanceState.make<State>(
      Effect.fn("Vcs.state")(function* (ctx) {
        if (ctx.project.vcs !== "git") {
          return { current: undefined, root: undefined }
        }

        const get = Effect.fnUntraced(function* () {
          return yield* git.branch(ctx.directory)
        })
        const [current, root] = yield* Effect.all([git.branch(ctx.directory), git.defaultBranch(ctx.directory)], {
          concurrency: 2,
        })
        const value = { current, root }
        log.info("initialized", { branch: value.current, default_branch: value.root?.name })

        yield* (yield* bus.subscribe(FileWatcher.Event.Updated)).pipe(
          Stream.tap(() => Effect.sync(invalidate)),
          Stream.filter((evt) => evt.properties.file.endsWith("HEAD")),
          Stream.runForEach((_evt) =>
            Effect.gen(function* () {
              const next = yield* get()
              if (next !== value.current) {
                log.info("branch changed", { from: value.current, to: next })
                value.current = next
                yield* bus.publish(Event.BranchUpdated, { branch: next })
              }
            }),
          ),
          Effect.forkScoped,
        )

        return value
      }),
    )

    return Service.of({
      init: Effect.fn("Vcs.init")(function* () {
        yield* InstanceState.get(state).pipe(Effect.forkIn(scope))
      }),
      branch: Effect.fn("Vcs.branch")(function* () {
        return yield* InstanceState.use(state, (x) => x.current)
      }),
      defaultBranch: Effect.fn("Vcs.defaultBranch")(function* () {
        return yield* InstanceState.use(state, (x) => x.root?.name)
      }),
      status: Effect.fn("Vcs.status")(function* () {
        const ctx = yield* InstanceState.context
        if (ctx.project.vcs !== "git") return []
        const ref = (yield* git.hasHead(ctx.directory)) ? "HEAD" : undefined
        const [list, stats] = yield* Effect.all(
          [git.status(ctx.directory), ref ? git.stats(ctx.directory, ref) : Effect.succeed([])],
          { concurrency: 2 },
        )
        const map = nums(stats)
        return yield* Effect.forEach(
          list.toSorted((a, b) => a.file.localeCompare(b.file)),
          (item) =>
            Effect.gen(function* () {
              const stat =
                map.get(item.file) ??
                (item.status === "added" ? yield* git.statUntracked(ctx.worktree, item.file) : undefined)
              return {
                file: item.file,
                additions: stat?.additions ?? 0,
                deletions: stat?.deletions ?? 0,
                status: item.status,
              } satisfies FileStatus
            }),
        )
      }),
      diff: Effect.fn("Vcs.diff")(function* (mode: Mode, options?: DiffOptions) {
        // An out-of-scope filename is a non-match, not a failed repository read.
        if (options?.file !== undefined) {
          const file = path.normalize(options.file)
          if (!options.file || path.isAbsolute(file) || file === ".." || file.startsWith(`..${path.sep}`)) return []
        }
        const value = yield* InstanceState.get(state)
        const ctx = yield* InstanceState.context
        if (ctx.project.vcs !== "git") return []
        if (mode === "git") {
          return yield* track(git, ctx.directory, (yield* git.hasHead(ctx.directory)) ? "HEAD" : undefined, options)
        }

        if (!value.root) return []
        if (value.current && value.current === value.root.name) return []
        const ref = yield* git.mergeBase(ctx.directory, value.root.ref)
        if (!ref) return []
        return yield* track(git, ctx.directory, ref, options)
      }),
      diffRaw: Effect.fn("Vcs.diffRaw")(function* () {
        const ctx = yield* InstanceState.context
        if (ctx.project.vcs !== "git") return ""
        const [hasHead, status] = yield* Effect.all([git.hasHead(ctx.directory), git.status(ctx.directory)], {
          concurrency: 2,
        })
        // 261203 Karina 与 diff 同口径：工作树 patch 为主，index-only 的块补在后面。
        const [worktreePatch, stagedPatch] = hasHead
          ? yield* Effect.all(
              [git.patchAll(ctx.directory, "HEAD"), git.patchAll(ctx.directory, "HEAD", { staged: true })],
              { concurrency: 2 },
            )
          : [undefined, undefined]
        const trackedChunks = new Map<string, string>()
        if (worktreePatch) collectPatches(worktreePatch, trackedChunks)
        if (stagedPatch) {
          const stagedChunks = new Map<string, string>()
          collectPatches(stagedPatch, stagedChunks)
          for (const [file, chunk] of stagedChunks) if (!trackedChunks.has(file)) trackedChunks.set(file, chunk)
        }
        const tracked = [...trackedChunks.values()].join("")
        const untrackedFiles = status.filter((item) => item.code === "??").map((item) => item.file)
        const batch =
          untrackedFiles.length > 0
            ? yield* git.patchUntrackedBatch(ctx.directory, untrackedFiles, {
                maxOutputBytes: MAX_TOTAL_PATCH_BYTES,
              })
            : undefined
        if (batch) {
          const byFile = new Map<string, string>()
          collectPatches(batch, byFile)
          const untracked = untrackedFiles.map((file) => byFile.get(file) ?? "").filter(Boolean)
          return [tracked, ...untracked].filter(Boolean).join("\n")
        }
        const untracked = yield* Effect.forEach(untrackedFiles, (file) =>
          git.patchUntracked(ctx.directory, file).pipe(Effect.map((patch) => patch.text)),
        )
        return [tracked, ...untracked].filter(Boolean).join("\n")
      }),
      apply: Effect.fn("Vcs.apply")(function* (input: ApplyInput) {
        const ctx = yield* InstanceState.context
        if (ctx.project.vcs !== "git") {
          return yield* new PatchApplyError({
            message: "Patch can't be applied because the project is not git-based",
            reason: "non-git",
          })
        }
        invalidate()
        const applied = yield* git.applyPatch(ctx.directory, input.patch).pipe(Effect.ensuring(Effect.sync(invalidate)))
        if (applied.exitCode !== 0) {
          return yield* new PatchApplyError({
            message: "Patch can't be applied",
            reason: "not-clean",
          })
        }
        return { applied: true }
      }),
    })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(Git.defaultLayer), Layer.provide(Bus.layer))

export * as Vcs from "./vcs"
