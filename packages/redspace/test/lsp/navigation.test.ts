import { expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdtemp, realpath, rm, symlink } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "node:os"
import { pathToFileURL } from "node:url"
import { navigate } from "@/lsp/navigation"

test("navigation uses current UTF-16 positions and only returns existing workspace files", async () => {
  // Keep the original spelling so this also exercises Windows 8.3 temp paths.
  const temp = await mkdtemp(path.join(tmpdir(), "redspace-navigation-"))
  const root = path.join(temp, "workspace")
  try {
    const source = path.join(root, "source.ts")
    const target = path.join(root, "target.ts")
    const outside = path.join(temp, "outside.ts")
    const escaped = path.join(root, "escaped.ts")
    const incoming = path.join(temp, "incoming.ts")
    const alias = path.join(temp, "workspace-alias")
    const line = 'const x = "🐉"; dragon()'
    await Bun.write(source, "import { dragon } from './target'\r\n" + line + "\r\n")
    await Bun.write(target, "export function dragon() {}")
    await Bun.write(outside, "private")
    await symlink(outside, escaped, "file")
    await symlink(source, incoming, "file")
    const physicalRoot = await realpath(root)
    await symlink(physicalRoot, alias, "junction")
    const input = {
      operation: "definition" as const,
      path: "source.ts",
      line: 2,
      column: line.indexOf("dragon") + 1,
      lineText: line,
    }
    const requested: unknown[] = []
    const start = { line: 0, character: 16 }
    const lspFor = (directory: string) => {
      const targetUri = pathToFileURL(path.join(directory, "target.ts")).href
      return {
        hasClients: () => Effect.succeed(true),
        touchFile: () => Effect.void,
        definition: (position: unknown) =>
          Effect.sync(() => {
            requested.push(position)
            return [
              { uri: targetUri, range: { start } },
              { targetUri, targetSelectionRange: { start } },
              { uri: pathToFileURL(outside).href, range: { start } },
              { uri: pathToFileURL(path.join(directory, "escaped.ts")).href, range: { start } },
              { uri: pathToFileURL(incoming).href, range: { start } },
              { uri: "https://example.com/demo.ts", range: { start } },
            ]
          }),
        references: () =>
          Effect.succeed(
            Array.from({ length: 120 }, (_, line) => ({ uri: targetUri, range: { start: { line, character: 0 } } })),
          ),
      }
    }
    const lsp = lspFor(root)
    const run = (inputOverride: Partial<Parameters<typeof navigate>[2]>) =>
      Effect.runPromise(navigate(lsp, root, { ...input, ...inputOverride }))
    const expected = { status: "ok", limited: false, locations: [{ path: "target.ts", line: 1, column: 17 }] } as const
    expect(await run({})).toEqual(expected)
    expect(requested).toEqual([{ file: await realpath(source), line: 1, character: input.column - 1 }])
    expect((await run({ lineText: "old text" })).status).toBe("stale")
    for (const invalid of ["../outside.ts", outside, "escaped.ts", "missing.ts"])
      expect((await run({ path: invalid })).status).toBe("unavailable")
    expect(requested).toHaveLength(1)
    const refs = await run({ operation: "references" })
    expect(refs.locations).toHaveLength(100)
    expect(refs.limited).toBe(true)
    expect(
      (await Effect.runPromise(navigate({ ...lsp, hasClients: () => Effect.succeed(false) }, root, input))).status,
    ).toBe("unsupported")
    expect(await Effect.runPromise(navigate(lspFor(alias), alias, input))).toEqual(expected)
    expect(await Effect.runPromise(navigate(lspFor(physicalRoot), alias, input))).toEqual(expected)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})
