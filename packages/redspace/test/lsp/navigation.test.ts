import { expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdtemp, rm, symlink } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "node:os"
import { pathToFileURL } from "node:url"
import { navigate } from "@/lsp/navigation"

test("navigation uses current UTF-16 positions and only returns existing workspace files", async () => {
  const temp = await mkdtemp(path.join(tmpdir(), "redspace-navigation-"))
  const root = path.join(temp, "workspace")
  try {
    const source = path.join(root, "source.ts")
    const target = path.join(root, "target.ts")
    const outside = path.join(temp, "outside.ts")
    const escaped = path.join(root, "escaped.ts")
    const line = 'const x = "🐉"; dragon()'
    await Bun.write(source, "import { dragon } from './target'\r\n" + line + "\r\n")
    await Bun.write(target, "export function dragon() {}")
    await Bun.write(outside, "private")
    await symlink(outside, escaped, "file")
    const input = { operation: "definition" as const, path: "source.ts", line: 2, column: line.indexOf("dragon") + 1, lineText: line }
    const requested: unknown[] = []
    const start = { line: 0, character: 16 }
    const lsp = {
      hasClients: () => Effect.succeed(true),
      touchFile: () => Effect.void,
      definition: (position: unknown) => Effect.sync(() => {
        requested.push(position)
        return [
          { uri: pathToFileURL(target).href, range: { start } },
          { targetUri: pathToFileURL(target).href, targetSelectionRange: { start } },
          { uri: pathToFileURL(outside).href, range: { start } },
          { uri: pathToFileURL(escaped).href, range: { start } },
          { uri: "https://example.com/demo.ts", range: { start } },
        ]
      }),
      references: () => Effect.succeed(Array.from({ length: 120 }, (_, line) =>
        ({ uri: pathToFileURL(target).href, range: { start: { line, character: 0 } } }),
      )),
    }
    const run = (inputOverride: Partial<Parameters<typeof navigate>[2]>) => Effect.runPromise(navigate(lsp, root, { ...input, ...inputOverride }))
    expect(await run({})).toEqual({ status: "ok", limited: false, locations: [{ path: "target.ts", line: 1, column: 17 }] })
    expect(requested).toEqual([{ file: source, line: 1, character: input.column - 1 }])
    expect((await run({ lineText: "old text" })).status).toBe("stale")
    for (const invalid of ["../outside.ts", outside, "escaped.ts", "missing.ts"])
      expect((await run({ path: invalid })).status).toBe("unavailable")
    expect(requested).toHaveLength(1)
    const refs = await run({ operation: "references" })
    expect(refs.locations).toHaveLength(100)
    expect(refs.limited).toBe(true)
    expect((await Effect.runPromise(navigate({ ...lsp, hasClients: () => Effect.succeed(false) }, root, input))).status).toBe("unsupported")
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})
