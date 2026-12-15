import { Effect } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { Companion } from "@/companion/companion"
import { Soul } from "@/soul"
import { ID_PATTERN } from "@/soul/schema"

type Files = Record<string, string | Uint8Array>

type ProfileFixture = {
  id: string
  name?: string
  soul?: string
  timezone?: string
  root?: string
  files?: Files
  archive?: Files
}

// Seed a saved profile directly. Files are relative to workspace/, with optional archive-level
// fixtures for inactive source copies retained by older versions.
export const seedCompanion = Effect.fn("test.seedCompanion")(function* (input: ProfileFixture) {
  const root = input.root ?? (yield* Companion.directory)
  const id = input.id
  if (!ID_PATTERN.test(id)) throw new Error("Invalid companion fixture id")
  const name = input.name ?? id
  const folder = path.join(root, id)
  const workspace = path.join(folder, "workspace")
  const directory = yield* Effect.promise(async () => {
    await fs.mkdir(workspace, { recursive: true })
    for (const [base, files] of [
      [workspace, input.files],
      [folder, input.archive],
    ] as const) {
      for (const [relative, content] of Object.entries(files ?? {})) {
        if (path.isAbsolute(relative) || relative.split(/[\\/]/).includes("..")) throw new Error("Invalid fixture path")
        const file = path.join(base, relative)
        await fs.mkdir(path.dirname(file), { recursive: true })
        await fs.writeFile(file, content, { flag: "wx" })
      }
    }
    return fs.realpath(workspace)
  })
  const souls = yield* Soul.Service.pipe(Effect.provide(Soul.defaultLayer))
  yield* souls
    .create({ id, name, content: input.soul ?? `# ${name}\n` })
    .pipe(Effect.provideService(Soul.directory, path.join(folder, "souls")), Effect.orDie)
  const profile = new Companion.Info({
    id,
    name,
    soulID: id,
    directory,
    createdAt: 1,
    files: Object.keys(input.files ?? {}).length,
    warnings: [],
    timezone: input.timezone ?? "UTC",
  })
  yield* Effect.promise(() =>
    fs.writeFile(path.join(folder, "profile.json"), JSON.stringify({ version: 2, digest: "fixture", profile }), {
      flag: "wx",
    }),
  )
  return profile
})
