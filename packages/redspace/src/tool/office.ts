import { Effect, Schema } from "effect"
import { realpath, stat, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { InstanceState } from "@/effect/instance-state"
import { assertExternalDirectoryEffect } from "./external-directory"
import * as Tool from "./tool"
import { OfficeFile } from "./office-file"

const file = Schema.NonEmptyString.check(Schema.isMaxLength(1024))
const positive = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const parameters = Schema.Struct({
  file,
  page: Schema.optional(positive),
  sheet: Schema.optional(Schema.String),
  offset: Schema.optional(positive),
  limit: Schema.optional(positive.check(Schema.isLessThanOrEqualTo(100))),
  version: Schema.optional(Schema.String),
  output: Schema.optional(file),
  changes: Schema.optional(Schema.Array(Schema.Struct({
    location: Schema.NonEmptyString,
    before: Schema.NonEmptyString.check(Schema.isMaxLength(8192)),
    after: Schema.String.check(Schema.isMaxLength(8192)),
  })).check(Schema.isMaxLength(50))),
})

export const OfficeTool = Tool.define("office", Effect.succeed({
  description: "Inspect a DOCX, PPTX slide (page starts at 1) or XLSX sheet. Locations are paragraph IDs or cell addresses. To copy or edit, supply the inspected version and a new output path. Omit changes to retain or restore an exact copy. Changes replace unique paragraph text or numeric input cells. Formula caches are not recalculations.",
  parameters,
  execute: (args: typeof parameters.Type, ctx: Tool.Context): Effect.Effect<Tool.ExecuteResult> => Effect.gen(function* () {
    const instance = yield* InstanceState.context
    const source = path.resolve(instance.directory, args.file)
    const input = yield* Effect.promise(() => realpath(source))
    if (!OfficeFile.extensions.test(input)) throw new Error("Choose DOCX, PPTX or XLSX")
    yield* assertExternalDirectoryEffect(ctx, input)
    yield* ctx.ask({
      permission: "read", patterns: [...new Set([source, input].map((file) => path.relative(instance.worktree, file)))],
      always: ["*"], metadata: { filepath: input },
    })
    const title = path.basename(input)
    const load = () => Effect.promise(async () => {
      if ((await stat(input)).size > 64 * 1024 * 1024) throw new Error("Office file exceeds 64 MiB")
      return readFile(input, { signal: ctx.abort })
    })
    const bytes = yield* load()
    const doc = OfficeFile.open(bytes, input)
    if (!args.output) {
      if (args.changes?.length) throw new Error("Specify a new output path")
      const matches = args.version === undefined ? undefined : args.version === doc.version
      return { title, metadata: {}, output: JSON.stringify({ ...doc.inspect(args), matches }) }
    }
    if (args.version !== doc.version) throw new Error("Inspect the current file before editing or copying")
    const target = path.resolve(instance.directory, args.output)
    if (path.extname(input).toLowerCase() !== path.extname(target).toLowerCase())
      throw new Error("Output format must match the original")
    const directory = yield* Effect.promise(() => realpath(path.dirname(target)))
    const output = path.join(directory, path.basename(target))
    yield* assertExternalDirectoryEffect(ctx, output, { write: true })
    yield* ctx.ask({
      permission: "edit", patterns: [path.relative(instance.worktree, output)],
      always: ["*"], metadata: { filepath: output, source: input, changes: args.changes?.length ?? 0 },
    })
    const changes = args.changes ?? []
    if (OfficeFile.fingerprint(yield* load()) !== doc.version) throw new Error("Source changed while waiting for permission")
    const location = changes.length ? doc.location(args) : {}
    const result = changes.length ? doc.edit(args, changes) : bytes
    const saved = OfficeFile.open(result, output)
    const receipt = yield* Effect.promise(async () => {
      await writeFile(output, result, { flag: "wx", signal: ctx.abort })
      const info = await stat(output)
      return { path: output, change: "created", bytes: info.size, modified: info.mtimeMs, version: saved.version }
    })
    const summary = { ...receipt, request: args.output, source: input, sourceVersion: doc.version, ...location,
      presentation: /\.pptx$/i.test(output) ? OfficeFile.presentation(result) : undefined,
      changed: changes.map((change) => change.location) }
    return { title: path.basename(output), metadata: { deliveries: [summary] }, output: JSON.stringify(summary) }
  }).pipe(Effect.orDie),
}))
