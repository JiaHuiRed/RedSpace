import { readFileSync } from "node:fs"
import { join } from "node:path"

// 只检查文件本身，间接导入的副作用由调用方用 --isolate 指定。
export function processBound(path: string) {
  return /\b(?:process\.(?:env|chdir)|Bun\.env|XDG_\w+|REDCODE_DB|mock\.module|spyOn|useFakeTimers|setSystemTime|globalThis)\b/.test(
    readFileSync(path, "utf8"),
  )
}

if (import.meta.main) {
  const cwd = join(import.meta.dir, "..", "test")
  const files = new Bun.Glob("**/*.test.{ts,tsx}").scanSync({ cwd, onlyFiles: true })
  const hits = [...files]
    .filter((file) => processBound(join(cwd, file)))
    .map((file) => file.replaceAll("\\", "/"))
    .sort()
  console.log(`process-bound test files (${hits.length}):`)
  for (const hit of hits) console.log(`  ${hit}`)
}
