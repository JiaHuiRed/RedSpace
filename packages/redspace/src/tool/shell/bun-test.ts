// Summarize only standalone Bun runs. Nothing here rewrites a command or changes its exit status.
export function bunTest(command: string, budget: number) {
  if (!/^bun(?:\.exe)?[ \t]+test(?:[ \t]+(?:--timeout(?:=|[ \t]+)\d+|[\w./\\][\w./\\-]*))*$/i.test(command.trim()))
    return
  let pending = ""
  let kept = ""
  let bytes = 0
  let passes = 0
  let invalid = false

  function line(raw: string) {
    const text = raw.replace(/\x1b\[[\d;]*m/g, "").replace(/\r$/, "")
    if (!bytes && !text) return
    if ((!bytes && !/^bun test v\d/.test(text)) || (bytes && text.startsWith("bun test v"))) {
      invalid = true
      return
    }
    if (text.startsWith("(pass) ")) {
      passes++
      return
    }
    // Keep all other output, including stack frames, skipped tests, warnings and arbitrary prints.
    bytes += Buffer.byteLength(text) + 1
    if (bytes > budget) invalid = true
    else kept += text + "\n"
  }

  function push(chunk: string) {
    if (invalid) return
    const text = pending + chunk
    let start = 0
    for (;;) {
      const end = text.indexOf("\n", start)
      if (end === -1) break
      line(text.slice(start, end))
      if (invalid) return
      start = end + 1
    }
    pending = text.slice(start)
    if (pending.length > budget) invalid = true
  }

  function summary(exit?: number | null) {
    if (invalid || !passes || (exit !== 0 && exit !== 1)) return
    if (pending) line(pending)
    if (invalid) return
    const counts = [...kept.matchAll(/^[ \t]*(\d+) (pass|skip|fail)$/gm)]
    const order = counts.map((m) => m[2]).join(" ")
    if (order !== "pass fail" && order !== "pass skip fail") return
    const skipped = counts.length === 3 ? Number(counts[1][1]) : 0
    const failures = Number(counts.at(-1)![1])
    if (Number(counts[0][1]) !== passes || exit !== (failures ? 1 : 0)) return
    const footer = kept.trimEnd().split("\n").at(-1) ?? ""
    const ran = /^Ran (\d+) tests? across \d+ files?\./.exec(footer)
    if (!ran || Number(ran[1]) !== passes + skipped + failures) return
    // Bun may list skipped and failed tests a second time. Check both lists, including order.
    const parts = kept.split(/^(\d+) tests? (skipped|failed):$/m)
    const names = {
      skipped: parts[0].match(/^\(skip\) .+$/gm) ?? [],
      failed: parts[0].match(/^\(fail\) .+$/gm) ?? [],
    }
    if (names.skipped.length !== skipped || names.failed.length !== failures) return
    const seen = new Set<string>()
    for (let i = 1; i < parts.length; i += 3) {
      const kind = parts[i + 1] as keyof typeof names
      if (seen.has(kind) || Number(parts[i]) !== names[kind].length) return
      seen.add(kind)
      const repeated = parts[i + 2].match(/^\((?:fail|skip)\) .+$/gm) ?? []
      if (repeated.length !== names[kind].length || repeated.some((name, j) => name !== names[kind][j])) return
    }
    return kept.trimEnd()
  }

  return { push, summary }
}
