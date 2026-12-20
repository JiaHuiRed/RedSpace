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
    const counts = [...kept.matchAll(/^[ \t]*(\d+) (pass|fail)$/gm)]
    if (counts.length !== 2 || counts[0][2] !== "pass" || counts[1][2] !== "fail") return
    const failures = Number(counts[1][1])
    if (Number(counts[0][1]) !== passes || exit !== (failures ? 1 : 0)) return
    const footer = kept.trimEnd().split("\n").at(-1) ?? ""
    const ran = /^Ran (\d+) tests? across \d+ files?\./.exec(footer)
    if (!ran || Number(ran[1]) !== passes + failures) return
    // Long reports repeat failure names below a separate header. Never discard a distinct failure.
    const parts = kept.split(/^(\d+) tests? failed:$/m)
    const failed = (text: string) => text.match(/^\(fail\) .+$/gm) ?? []
    const names = failed(parts[0])
    if (names.length !== failures || parts.length > 3) return
    if (parts.length === 3) {
      if (Number(parts[1]) !== failures) return
      const repeated = failed(parts[2])
      if (repeated.length !== names.length || repeated.some((name, i) => name !== names[i])) return
    }
    return kept.trimEnd()
  }

  return { push, summary }
}
