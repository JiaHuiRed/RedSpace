import path from "node:path"
import { Effect, Stream } from "effect"
import type { Ripgrep } from "@/file/ripgrep"
import { Filesystem } from "@/util/filesystem"
import { indentedCode } from "./rci-symbol"
import { excludes, type workspace } from "./rci-workspace"
import type * as Tool from "./tool"

type Access = Effect.Success<ReturnType<typeof workspace>>

// Literal relative imports only. A matching path is a lead, not compiler resolution.
// Intersect with rg's normal file list before following paths, so ignored files stay ignored.
export const importHints = Effect.fnUntraced(function* (
  access: Access,
  rg: Ripgrep.Interface,
  ctx: Tool.Context,
  directory: string,
  sources: Map<string, string>,
) {
  const { root, getFile, askRead } = access
  const candidates = new Map<string, string>()
  const resources: { file: string; target: string }[] = []
  for (const [file, source] of [...sources].slice(0, 3)) {
    const add = (target: string) => {
      const full = path.resolve(root, path.dirname(file), target)
      if (Filesystem.contains(directory, full)) candidates.set(path.relative(root, full), file)
    }
    const head = source.slice(0, 32768)
    const code = file.endsWith(".gd") ? indentedCode(head).split("\n") : undefined
    for (const [i, line] of head.split("\n").entries()) {
      if (candidates.size + resources.length >= 96) break
      if (code) {
        if (!/^\s*(?:extends|const|var)\s/.test(code[i] ?? "")) continue
        const base = /^\s*extends\s+(["'])([^"'\\]+\.gd)\1\s*(?:#.*)?$/.exec(line)?.[2]
        const load =
          /^\s*(?:const|var)\s+\w+\s*(?::\s*\w*\s*)?=\s*(?:preload|load)\(\s*(["'])(res:\/\/[^"'\\]+\.gd)\1\s*\)\s*(?:#.*)?$/.exec(
            line,
          )?.[2]
        const target = base ?? load
        if (target?.startsWith("res://")) resources.push({ file, target: target.slice(6) })
        else if (base && !base.includes(":") && !path.isAbsolute(base)) add(base)
        continue
      }
      const relative =
        /^\s*(?:(?:import|export)\s+(?:.*?\sfrom\s+)?|(?:const|let|var)\s+[^=]+=\s*require\(\s*)["'](\.\.?\/[^"']+)["']/.exec(
          line,
        )?.[1]
      const include = /^\s*#\s*include\s*"([^"]+)"/.exec(line)?.[1]
      const py = /^\s*from\s+\.([\w.]+)\s+import\b/.exec(line)?.[1]
      const mod = /^\s*(?:pub\s+)?mod\s+(\w+)\s*;/.exec(line)?.[1]
      if (include) add(include)
      if (py && !py.startsWith(".")) add(py.replaceAll(".", "/") + ".py")
      if (mod) add(mod + ".rs")
      if (!relative) continue
      add(relative)
      if (relative.endsWith(".js")) add(relative.slice(0, -3) + ".ts")
      if (!path.extname(relative))
        for (const ext of [".ts", ".tsx", ".js", ".jsx", "/index.ts", "/index.js"]) add(relative + ext)
    }
  }
  if (!candidates.size && !resources.length) return ""
  yield* ctx.ask({
    permission: "glob",
    patterns: ["**/*"],
    always: ["*"],
    metadata: { path: directory, pattern: "**/*" },
  })
  const list = yield* rg.files({ cwd: root, glob: excludes, follow: false, signal: ctx.abort }).pipe(
    Stream.take(6001),
    Stream.runCollect,
    Effect.map((v) => Array.from(v)),
  )
  const visible = list.slice(0, 6000).map((p) => path.normalize(p))
  // Resolve res:// only against a visible project root. An incomplete list could hide a nearer one.
  if (resources.length && list.length <= 6000) {
    const projects = visible
      .filter((p) => path.basename(p) === "project.godot")
      .map((p) => path.resolve(root, path.dirname(p)))
      .sort((a, b) => b.length - a.length)
    for (const { file, target } of resources) {
      const project = projects.find((base) => Filesystem.contains(base, path.resolve(root, file)))
      if (!project) continue
      const full = path.resolve(project, target)
      if (Filesystem.contains(project, full) && Filesystem.contains(directory, full))
        candidates.set(path.relative(root, full), file)
    }
  }
  const hits = visible.filter((p) => candidates.has(p)).sort()
  const rows: string[] = []
  for (const file of hits.slice(0, 6)) {
    ctx.abort.throwIfAborted()
    const target = yield* getFile(path.resolve(root, file))
    if (!target || !Filesystem.contains(directory, target.physical)) continue
    yield* askRead([target])
    const line = JSON.stringify(candidates.get(file)) + " → " + JSON.stringify(file)
    if (Buffer.byteLength(line) <= 240) rows.push(line)
  }
  if (list.length > 6000 || hits.length > 6) rows.push("[partial file list]")
  return rows.length ? "Local import candidates:\n" + rows.join("\n") : ""
})
