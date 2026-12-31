import { Effect, Schema } from "effect"
import { lstat, readdir, readlink } from "node:fs/promises"
import path from "node:path"
import { Hash } from "@redcode-ai/core/util/hash"
import type { Git } from "@/git"
import type { Patch } from "./index"

export class RestoreError extends Schema.TaggedError<RestoreError>()("SnapshotRestoreError", {
  message: Schema.String,
  file: Schema.optional(Schema.String),
  partial: Schema.optional(Schema.Boolean),
}) {}

export type Blobs = { before: string | null; after: string | null }
export type RewindPatch = Patch & {
  expected?: string
  checkpoint?: boolean
  recorded?: ReadonlyMap<string, Blobs | undefined>
}
type Entry = { mode: string; oid: string }
type Change = { file: string; tree: string; before?: Entry; after?: Entry }
const same = (a?: Entry, b?: Entry) => a?.oid === b?.oid && a?.mode === b?.mode
export const incomplete = () =>
  new RestoreError({ message: "File snapshots are incomplete. Cannot restore this change safely." })
const conflict = (file: string) =>
  new RestoreError({ file, message: `Cannot verify the current contents of ${file}. Check local edits.` })
const validTree = (hash: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash)
const batchSize = 64
// Prove only the omissions made at capture time. Consulting today's ignore
// rules here could let a later .gitignore change hide an incomplete patch.
export const ignoredHash = (files: string[]) => (files.length ? Hash.fast(files.toSorted().join("\0")) : undefined)

// Called with the private snapshot index locked and refreshed. Check *all* the
// recorded steps before the first write, even if two steps touch the same file.
export const applyRewind = Effect.fn("Snapshot.applyRewind")(function* (
  git: Git.Interface["command"],
  state: { worktree: string; gitdir: string },
  current: string,
  patches: RewindPatch[],
) {
  const cwd = state.worktree
  const run = Effect.fnUntraced(function* (args: string[], stdin?: string) {
    const result = yield* git(
      [
        "-c",
        "core.longpaths=true",
        "-c",
        "core.symlinks=true",
        "--literal-pathspecs",
        "--git-dir",
        state.gitdir,
        "--work-tree",
        cwd,
        ...args,
      ],
      { cwd, stdin },
    )
    if (result.code !== 0 || result.truncated) return yield* incomplete()
    return result.text
  })
  const needs = new Map<string, Set<string>>()
  const relative = (file: string) => path.relative(cwd, file).split(path.sep).join("/")
  const steps = []
  for (const patch of patches) {
    const files = new Set<string>()
    for (const file of patch.files) {
      const rel = relative(file)
      if (!rel || path.isAbsolute(rel) || rel === ".." || rel.startsWith("../")) {
        if (patch.expected !== undefined) return yield* incomplete()
        continue
      }
      files.add(rel)
    }
    if (!files.size && patch.expected === undefined) continue
    for (const hash of [current, patch.hash, patch.expected]) {
      if (hash === undefined) continue
      if (!validTree(hash)) return yield* incomplete()
      const paths = needs.get(hash) ?? new Set<string>()
      for (const file of files) paths.add(file)
      needs.set(hash, paths)
    }
    if (patch.expected !== undefined) {
      const names = yield* run([
        "diff-tree",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        "-r",
        "--name-only",
        "-z",
        patch.hash,
        patch.expected,
      ])
      const changed = names.split("\0").filter(Boolean)
      const omitted = changed.filter((file) => !files.has(file))
      if (changed.length !== files.size + omitted.length || ignoredHash(omitted) !== patch.ignoredHash)
        return yield* incomplete()
    }
    steps.push({ ...patch, files })
  }

  const entries = new Map<string, Map<string, Entry>>()
  for (const [hash, paths] of needs) {
    const tree = new Map<string, Entry>()
    const names = [...paths]
    for (let i = 0; i < names.length; i += batchSize) {
      const output = yield* run(["ls-tree", "-r", "-z", hash, "--", ...names.slice(i, i + batchSize)])
      for (const line of output.split("\0").filter(Boolean)) {
        const match = /^(\d+) blob ([a-f0-9]+)\t(.+)$/s.exec(line)
        if (!match || !paths.has(match[3]!)) return yield* incomplete()
        tree.set(match[3]!, { mode: match[1]!, oid: match[2]! })
      }
    }
    entries.set(hash, tree)
  }

  // Input order is destination first. Simulate each step from the present
  // backwards; a manual edit between two Agent writes breaks the chain too.
  const changes = new Map<string, Change>()
  const parents = new Set<string>()
  for (const step of steps.reverse()) {
    for (const file of step.files) {
      const before = entries.get(current)?.get(file)
      const previous = changes.get(file)
      const after = entries.get(step.hash)?.get(file)
      const blobs = step.recorded?.get(path.resolve(cwd, file))
      if (blobs && step.expected && (
        (after?.oid ?? null) !== blobs.before ||
        (entries.get(step.expected)?.get(file)?.oid ?? null) !== blobs.after
      )) return yield* conflict(file)
      if (step.checkpoint && (!previous || !same(previous.after, after))) return yield* incomplete()
      if (
        step.expected !== undefined &&
        !same(previous ? previous.after : before, entries.get(step.expected)?.get(file))
      )
        return yield* conflict(file)
      // A later child path supersedes a transient file at its parent. Never
      // create the file only to replace it with a directory during the same undo.
      if (parents.has(file) && !before && step.expected === undefined) continue
      for (let dir = path.posix.dirname(file); dir !== "."; dir = path.posix.dirname(dir)) parents.add(dir)
      changes.set(file, { file, tree: step.hash, before, after })
    }
  }
  const blobs = new Set<string>()
  for (const change of changes.values()) {
    if (change.before) blobs.add(change.before.oid)
    if (change.after) blobs.add(change.after.oid)
  }
  if (blobs.size) {
    const types = (yield* run(["cat-file", "--batch-check=%(objecttype)"], [...blobs].join("\n") + "\n"))
      .trim()
      .split(/\r?\n/)
    if (types.length !== blobs.size || types.some((type) => type !== "blob")) return yield* incomplete()
  }

  // A directory-to-file change must not remove an ignored or untracked child.
  // Validate ordinary directories only, without following junctions or symlinks.
  const checkChildren = Effect.fnUntraced(function* (root: string) {
    const dirs = [root]
    for (const dir of dirs) {
      const children = yield* Effect.tryPromise({
        try: () => readdir(path.join(cwd, dir), { withFileTypes: true }),
        catch: () => conflict(dir),
      })
      for (const child of children) {
        const file = `${dir}/${child.name}`
        if (child.isDirectory() && parents.has(file)) dirs.push(file)
        else if (!changes.has(file) || child.isDirectory()) return yield* conflict(file)
      }
    }
  })
  const inspect = Effect.fnUntraced(function* (file: string) {
    const full = path.join(cwd, file)
    const stat = (name: string) =>
      Effect.tryPromise({
        try: () =>
          lstat(name).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error
          }),
        catch: () => conflict(file),
      })
    let dir = ""
    for (const segment of file.split("/").slice(0, -1)) {
      dir = dir ? `${dir}/${segment}` : segment
      const parent = yield* stat(path.join(cwd, dir))
      if (!parent || (parent.isFile() && changes.has(dir))) return
      if (!parent.isDirectory()) return yield* conflict(file)
    }
    const info = yield* stat(full)
    if (!info) return
    if (info.isDirectory() && parents.has(file)) {
      yield* checkChildren(file)
      return
    }
    if (info.isSymbolicLink()) {
      const link = yield* Effect.tryPromise({ try: () => readlink(full), catch: () => conflict(file) })
      return { mode: "120000", oid: (yield* run(["hash-object", "--stdin"], link)).trim() }
    }
    if (!info.isFile()) return yield* conflict(file)
    return { mode: info.mode & 0o100 ? "100755" : "100644", oid: undefined }
  })
  const write = Effect.fnUntraced(function* (tree: string, paths: string[]) {
    // Git rejects a child pathspec when the source contains a file at its
    // parent. Use the parent only if the whole verified subtree moves together.
    const roots = new Set(paths)
    for (const file of paths) {
      if (!parents.has(file)) continue
      for (const child of changes.keys()) {
        if (!child.startsWith(`${file}/`)) continue
        if (!roots.has(child)) return yield* conflict(child)
        roots.delete(child)
      }
    }
    yield* run(
      ["restore", `--source=${tree}`, "--staged", "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"],
      [...roots].join("\0") + "\0",
    )
  })
  const groups = new Map<string, Change[]>()
  for (const change of changes.values()) {
    if (same(change.before, change.after)) continue
    const group = groups.get(change.tree) ?? []
    group.push(change)
    groups.set(change.tree, group)
  }
  const check = Effect.fnUntraced(function* (group: Change[], side: "before" | "after") {
    const regular = yield* Effect.forEach(
      group,
      (item) =>
        Effect.gen(function* () {
          const live = yield* inspect(item.file)
          const expected = item[side]
          if (live?.mode !== expected?.mode || (live?.oid && live.oid !== expected?.oid))
            return yield* conflict(item.file)
          if (live && !live.oid) return item
        }),
      { concurrency: 8 },
    )
    // Compare worktree bytes, not the index's mtime cache. Batch paths to avoid
    // spawning a Git process per file on every preflight and post-write check.
    const files = regular.filter((item) => item !== undefined)
    for (let i = 0; i < files.length; i += batchSize) {
      const batch = files.slice(i, i + batchSize)
      const result = yield* run(["hash-object", "--no-filters", "--", ...batch.map((item) => item.file)])
      const hashes = result.trim().split(/\r?\n/)
      if (hashes.length !== batch.length) return yield* incomplete()
      for (const [index, item] of batch.entries()) {
        if (hashes[index] !== item[side]?.oid) return yield* conflict(item.file)
      }
    }
  })
  yield* check([...changes.values()], "before")
  const attempted: Change[] = []
  yield* Effect.gen(function* () {
    for (const [tree, group] of groups) {
      if (attempted.length) yield* check(group, "before")
      attempted.push(...group)
      yield* write(
        tree,
        group.map((item) => item.file),
      )
      yield* check(group, "after")
    }
  }).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        // Never overwrite a third state introduced by another writer during the operation.
        const rollback = []
        for (const item of attempted) {
          const matches = yield* Effect.isSuccess(check([item], "after"))
          if (matches) rollback.push(item.file)
        }
        if (rollback.length) yield* write(current, rollback)
        yield* check(attempted, "before")
      }).pipe(
        Effect.mapError(
          () =>
            new RestoreError({
              partial: true,
              message: "Restore failed and some files may have changed. Check the worktree.",
            }),
        ),
        Effect.andThen(Effect.fail(error)),
      ),
    ),
    Effect.uninterruptible,
  )
})
