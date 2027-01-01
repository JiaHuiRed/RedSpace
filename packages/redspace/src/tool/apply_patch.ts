import * as path from "path"
import { Cause, Effect, Schema } from "effect"
import * as Tool from "./tool"
import { Bus } from "../bus"
import { FileWatcher } from "../file/watcher"
import { InstanceState } from "@/effect/instance-state"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Patch } from "../patch"
import { createTwoFilesPatch, diffLines } from "diff"
import { assertExternalDirectoryEffect } from "./external-directory"
import { errorMessage } from "@/util/error"
import { LSP } from "@/lsp/lsp"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import DESCRIPTION from "./apply_patch.md" with { type: "text" }
import { File } from "../file"
import { Format } from "../format"
import * as Bom from "@/util/bom"
import { Instruction } from "@/session/instruction"
import { FileTime } from "@/file/time"
import { fileSnapshot, verifyFile, withFileLocks, writeReceipt } from "./file-lock"
import { checkDiary, save } from "@/session/partner-guard"

type Progress = Map<string, { label: string; state: string }>

// Only expose paths and observed stages. A failed write can still have changed the file.
function progressHint(progress: Progress, stopped = true) {
  const groups = Map.groupBy(progress.values(), (item) => item.state)
  if ((groups.get("Not started")?.length ?? 0) === progress.size) return ""
  const lines = [stopped
    ? "Patch stopped. Check uncertain paths before retrying only outstanding changes."
    : "Formatting failed. Check affected files before further edits."]
  for (const [state, entries] of groups) {
    const shown = entries.slice(0, 4).map(({ label }) =>
      JSON.stringify(label.length > 160 ? label.slice(0, 72) + "…" + label.slice(-80) : label),
    )
    if (entries.length > shown.length) shown.push(`+${entries.length - shown.length} more`)
    lines.push(`${state}: ${shown.join(", ")}`)
  }
  return lines.join("\n")
}

export const Parameters = Schema.Struct({
  // 261031 Red 字段名对齐 Codex（原来是 patchText）——DeepSeek 官方 harness 用 2,226 次
  // DS-Bench/DeepSWE rollout 测出 14% 的调用直接发 {"input": ...}，模型先验比工具命名顽固。
  input: Schema.String.annotate({ description: "The full patch text that describes all changes to be made" }),
})

export const ApplyPatchTool = Tool.define(
  "apply_patch",
  Effect.gen(function* () {
    const instruction = yield* Instruction.Service
    const lsp = yield* LSP.Service
    const flags = yield* RuntimeFlags.Service
    const afs = yield* AppFileSystem.Service
    const format = yield* Format.Service
    const bus = yield* Bus.Service

    const run = Effect.fn("ApplyPatchTool.execute")(function* (
      params: Schema.Schema.Type<typeof Parameters>,
      ctx: Tool.Context,
      progress: Progress,
    ) {
      if (!params.input) {
        return yield* Effect.fail(new Error("input is required"))
      }

      const instance = yield* InstanceState.context
      let hunks: Patch.FilePlan[]
      try {
        hunks = Patch.planFiles(Patch.parsePatch(params.input).hunks, (file) => path.resolve(instance.directory, file))
      } catch (error) {
        return yield* Effect.fail(new Error(`apply_patch verification failed: ${error}`))
      }

      if (hunks.length === 0) {
        const normalized = params.input.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim()
        if (normalized === "*** Begin Patch\n*** End Patch") {
          return yield* Effect.fail(new Error("patch rejected: empty patch"))
        }
        return yield* Effect.fail(new Error("apply_patch verification failed: no hunks found"))
      }

      // Validate file paths and check permissions
      const fileChanges: Array<{
        filePath: string
        oldContent: string | undefined
        newContent: string
        type: "add" | "update" | "delete" | "move"
        movePath?: string
        deleted?: ReturnType<typeof writeReceipt>
        diff: string
        overwrite?: true
        additions: number
        deletions: number
        bom: boolean
      }> = []

      let totalDiff = ""
      const inputs = new Map<string, { version: string; source?: Bom.Decoded }>()

      // Distinct path spellings can still write the same target through links or case aliases.
      const paths = new Set<string>()
      const ids = new Set<string>()
      const reserve = Effect.fnUntraced(function* (file: string) {
        yield* assertExternalDirectoryEffect(ctx, file, { write: true })
        const { key, id, version } = fileSnapshot(file)
        if (paths.has(key) || (id && ids.has(id))) {
          return yield* Effect.fail(
            new Error(`apply_patch verification failed: ${file} refers to the same file as an earlier path. Use one path. No files written.`),
          )
        }
        paths.add(key)
        if (id) ids.add(id)
        return version
      })

      for (const hunk of hunks) {
        const filePath = hunk.path
        const version = yield* reserve(filePath)

        switch (hunk.type) {
          case "add": {
            // 260811 cc audit R2 补遗：apply_patch 是 gpt 系模型的写路径，与 write/edit 同款
            // "写前已读"守卫（见 file/time.ts）。断言全部放校验阶段——任一文件过期则整个
            // patch 一个字都不落盘，保住 all-or-nothing。add 撞上已有文件即整文件覆盖，
            // 语义同 write，须先读过。
            const exists = yield* afs.existsSafe(filePath)
            if (exists) yield* FileTime.assert(ctx.sessionID, filePath)
            const source = exists ? yield* Bom.readFile(afs, filePath) : undefined
            inputs.set(filePath, { version, source })
            const changed = source && Bom.detectEncodingChange(source.encoding)
            if (changed) return yield* Effect.fail(new Error(`apply_patch verification failed: ${filePath} ${changed}`))
            const oldContent = source?.text ?? ""
            const next = Bom.split(Patch.addContents(hunk.contents))
            const diff = createTwoFilesPatch(filePath, filePath, oldContent, next.text)

            let additions = 0
            let deletions = 0
            for (const change of diffLines(oldContent, next.text)) {
              if (change.added) additions += change.count || 0
              if (change.removed) deletions += change.count || 0
            }

            fileChanges.push({
              filePath,
              oldContent: source?.bom ? "\uFEFF" + oldContent : source?.text,
              newContent: Bom.join(next.text, next.bom),
              type: exists ? "update" : "add",
              ...(exists && { overwrite: true as const }),
              diff,
              additions,
              deletions,
              bom: next.bom,
            })

            totalDiff += diff + "\n"
            break
          }

          case "update": {
            // Check if file exists for update
            const stats = yield* afs.stat(filePath).pipe(Effect.catch(() => Effect.succeed(undefined)))
            if (!stats || stats.type === "Directory") {
              return yield* Effect.fail(
                new Error(`apply_patch verification failed: Failed to read file to update: ${filePath}`),
              )
            }

            // 261031 Red update 不再要求「本会话先读过」：hunk 上下文匹配在文件不一致时
            // 本来就会拒绝，额外一道 read-first/stale 断言只是把可行补丁变成一次往返。
            // 依据 DeepSeek 官方 harness 的 2,226 次 DS-Bench/DeepSWE rollout：policy 开启
            // 时这类拒绝占 apply_patch 失败的 29–41%。delete 分支保留断言——整文件移除
            // 没有上下文可校验，删错版本不可逆。
            const source = yield* Bom.readFile(afs, filePath)
            inputs.set(filePath, { version, source })
            // 260730 Karina 非 UTF-8 的原文不写回：下面只会写 UTF-8，写了就等于悄悄转编码
            const changed = Bom.detectEncodingChange(source.encoding)
            if (changed) return yield* Effect.fail(new Error(`apply_patch verification failed: ${filePath} ${changed}`))
            const oldContent = source.text
            let newContent = oldContent
            let bom = source.bom

            // Apply the update chunks to get new content
            try {
              const fileUpdate = Patch.deriveUpdates(
                filePath,
                hunk.groups,
                Bom.join(source.text, source.bom),
              )
              newContent = fileUpdate.content
              bom = fileUpdate.bom
            } catch (error) {
              return yield* Effect.fail(new Error(`apply_patch verification failed: ${error}`))
            }

            const diff = createTwoFilesPatch(filePath, filePath, oldContent, newContent)

            let additions = 0
            let deletions = 0
            for (const change of diffLines(oldContent, newContent)) {
              if (change.added) additions += change.count || 0
              if (change.removed) deletions += change.count || 0
            }

            const movePath = hunk.move_path
            if (movePath) {
              const destination = yield* reserve(movePath)
              if (yield* afs.exists(movePath)) return yield* Effect.fail(Patch.moveConflict(movePath))
              inputs.set(movePath, { version: destination })
            }

            fileChanges.push({
              filePath,
              oldContent: source.bom ? "\uFEFF" + oldContent : oldContent,
              newContent: Bom.join(newContent, bom),
              type: hunk.move_path ? "move" : "update",
              movePath,
              diff,
              additions,
              deletions,
              bom,
            })

            totalDiff += diff + "\n"
            break
          }

          case "delete": {
            // 删除同样要求本会话读过且未被外部改动——删错版本比写错更不可逆
            yield* FileTime.assert(ctx.sessionID, filePath)
            const bytes = yield* afs.readFile(filePath).pipe(
              Effect.catch((error) =>
                Effect.fail(
                  new Error(
                    `apply_patch verification failed: ${error instanceof Error ? error.message : String(error)}`,
                  ),
                ),
              ),
            )
            const source = Bom.decode(bytes)
            inputs.set(filePath, { version, source })
            const contentToDelete = source.text
            const deleteDiff = createTwoFilesPatch(filePath, filePath, contentToDelete, "")

            const deletions = diffLines(contentToDelete, "")[0]?.count ?? 0

            fileChanges.push({
              filePath,
              oldContent: source.bom ? "\uFEFF" + contentToDelete : contentToDelete,
              newContent: "",
              type: "delete",
              // Deletions, unlike edits, also accept legacy encodings.
              deleted: writeReceipt(ctx.snapshot, bytes),
              diff: deleteDiff,
              additions: 0,
              deletions,
              bom: source.bom,
            })

            totalDiff += deleteDiff + "\n"
            break
          }
        }
      }

      const pending = yield* instruction.beforeWrite(ctx, [...inputs.keys()])
      if (pending) return pending

      // Build per-file metadata for UI rendering (used for both permission and result)
      const files = fileChanges.map((change) => ({
        filePath: change.filePath,
        relativePath: path.relative(instance.worktree, change.movePath ?? change.filePath).replaceAll("\\", "/"),
        type: change.type,
        ...(change.overwrite && { overwrite: true }),
        patch: change.diff,
        additions: change.additions,
        deletions: change.deletions,
        movePath: change.movePath,
      }))

      // Check permissions if needed
      const relativePaths = [...inputs.keys()].map((file) => path.relative(instance.worktree, file).replaceAll("\\", "/"))
      yield* ctx.ask({
        permission: "edit",
        patterns: relativePaths,
        always: ["*"],
        metadata: {
          filepath: relativePaths.join(", "),
          diff: totalDiff,
          files,
        },
      })

      // 260603 Red Delete operations require explicit confirmation
      const deletes = fileChanges.filter((c) => c.type === "delete")
      for (const del of deletes) {
        yield* ctx.ask({
          permission: "delete",
          patterns: [path.relative(instance.worktree, del.filePath).replaceAll("\\", "/")],
          always: [],
          metadata: {
            filepath: del.filePath,
            diff: del.diff,
          },
        })
      }

      // Recheck every source and destination before the first side effect,
      // including writes managed by the partner guard. Never hold locks over a prompt.
      const updates: Array<{ file: string; event: "add" | "change" | "unlink" }> = []
      let formatFailed = false
      const notice = yield* withFileLocks([...inputs.keys()], Effect.gen(function* () {
        yield* checkDiary(ctx, fileChanges)
        for (const [file, input] of inputs) {
          yield* verifyFile(afs, file, input.version, input.source, ctx.abort)
        }
        for (const file of files) {
          const label = file.movePath
            ? path.relative(instance.worktree, file.filePath).replaceAll("\\", "/") + " -> " + file.relativePath
            : file.relativePath
          progress.set(file.filePath, { label, state: "Not started" })
        }
        // A managed file is committed before the ordinary writes, regardless of patch order.
        const { saved, notice } = yield* save(ctx, fileChanges, (file) => {
          progress.get(file)!.state = "Write unconfirmed"
        })
        for (const file of saved) progress.get(file)!.state = "Written"

        for (const change of fileChanges) {
          ctx.abort.throwIfAborted()
          const { filePath, movePath } = change
          const item = progress.get(filePath)!
          if (change.type === "delete") {
            item.state = "Deletion unconfirmed"
            yield* afs.remove(filePath)
            item.state = "Deleted"
            updates.push({ file: filePath, event: "unlink" })
            continue
          }

          const edited = movePath ?? filePath
          const managed = saved.has(filePath)
          if (!managed) {
            item.state = movePath ? "Target write unconfirmed, source untouched" : "Write unconfirmed"
            if (movePath || change.type === "add") {
              yield* Patch.createTarget(afs, edited, change.newContent, movePath ? "move" : "add").pipe(
                Effect.tapErrorTag("CreateConflict", () => Effect.sync(() => {
                  item.state = "Not written (already exists)"
                })),
              )
            } else yield* afs.writeWithDirs(edited, change.newContent)
          }
          updates.push({ file: edited, event: inputs.get(edited)?.source ? "change" : "add" })
          if (movePath) {
            item.state = "Target written, source removal unconfirmed"
            ctx.abort.throwIfAborted()
            yield* afs.remove(filePath)
            updates.push({ file: filePath, event: "unlink" })
          }
          const done = movePath ? "Moved" : "Written"
          item.state = done + ", check final content after formatting"
          let failed = false
          if (!managed && (yield* format.file(edited, () => { failed = true }))) {
            change.newContent = Bom.join(yield* Bom.syncFile(afs, edited, change.bom), change.bom)
          }
          formatFailed ||= failed
          item.state = failed ? done + ", formatting failed" : done
          yield* FileTime.record(ctx.sessionID, edited)
          yield* bus.publish(File.Event.Edited, { file: edited })
        }
        return notice
      })).pipe(
        // Notify only observed changes, including those preceding a later error.
        Effect.ensuring(Effect.suspend(() =>
          Effect.forEach(updates, (update) => bus.publish(FileWatcher.Event.Updated, update), { discard: true }),
        )),
      )

      // Notify LSP of file changes and collect diagnostics
      // 261119 Red REDCODE_DISABLE_LSP_DIAGNOSTICS：只同步文档状态，不等诊断也不注入（同 edit.ts）
      for (const change of fileChanges) {
        if (change.type === "delete") continue
        const target = change.movePath ?? change.filePath
        yield* lsp.touchFile(target, flags.disableLspDiagnostics ? "sync" : "document")
      }
      const diagnostics = flags.disableLspDiagnostics ? {} : yield* lsp.diagnostics()

      // Generate output summary
      const summaryLines = fileChanges.map((change) => {
        if (change.type === "add") {
          return `A ${path.relative(instance.worktree, change.filePath).replaceAll("\\", "/")}`
        }
        if (change.type === "delete") {
          return `D ${path.relative(instance.worktree, change.filePath).replaceAll("\\", "/")}`
        }
        const target = change.movePath ?? change.filePath
        return `M ${path.relative(instance.worktree, target).replaceAll("\\", "/")}`
      })
      const header = formatFailed ? progressHint(progress, false) : "Success. Updated the following files:"
      let output = `${header}\n${summaryLines.join("\n")}`

      for (const change of fileChanges) {
        if (change.type === "delete") continue
        const target = change.movePath ?? change.filePath
        const block = LSP.Diagnostic.report(target, diagnostics[AppFileSystem.normalizePath(target)] ?? [])
        if (!block) continue
        const rel = path.relative(instance.worktree, target).replaceAll("\\", "/")
        output += `\n\nLSP errors detected in ${rel}, please fix:\n${block}`
      }

      const receipts = files.map((file, i) => {
        const change = fileChanges[i]!
        const receipt = change.deleted ?? writeReceipt(ctx.snapshot, change.oldContent, change.newContent, change.type === "move")
        return { ...file, ...receipt }
      })
      return {
        title: output,
        metadata: {
          diff: totalDiff,
          files: receipts,
          changed: receipts.some((file) => file.changed),
          diagnostics,
        },
        output: output + notice,
      }
    })

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) => {
        const progress: Progress = new Map()
        return run(params, ctx, progress).pipe(
          Effect.onInterrupt(() => {
            const patchProgress = progressHint(progress)
            return patchProgress ? ctx.metadata({ metadata: { patchProgress } }) : Effect.void
          }),
          Effect.catchCause((cause) => {
            const hint = progressHint(progress)
            if (!hint || Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause)
            const reason = Cause.squash(cause)
            return Effect.die(new Error(`${hint}\n${errorMessage(reason)}`, { cause: reason }))
          }),
          Effect.orDie,
        )
      },
    }
  }),
)
