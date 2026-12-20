import type { MessageV2 } from "./message-v2"

const header = "[Past code_symbol locations, verify against live files before use]"
const relative = /^(?![\\/])(?!.*(?:^|[\\/])\.{1,2}(?:[\\/]|$))[\p{L}\p{N}\p{M}_@+./\\ ()\[\]$-]{1,240}$/u
const qualified = /^[\p{L}\p{N}\p{M}_$]+(?:\.[\p{L}\p{N}\p{M}_$]+)*$/u

// Only the current, checked interval can contribute new hints. Old blocks retain their own
// history but do not recursively donate coordinates when merged. Never open files here.
export function codeLocations(messages: MessageV2.WithParts[], start: number, end: number, summary: string) {
  const revisions = new Map<string, string>()
  const symbols = new Set<string>()
  const rows = [header]
  let bytes = Buffer.byteLength(header)
  history: for (let i = messages.length - 1; i >= start; i--) {
    const message = messages[i]!
    if (message.info.role !== "assistant") continue
    for (let j = message.parts.length - 1; j >= 0; j--) {
      const part = message.parts[j]!
      if (part.type !== "tool" || part.state.status !== "completed") continue
      // Writes can move declarations or rename files. Avoid inferring affected paths from patch text.
      if (["edit", "write", "apply_patch", "multiedit"].includes(part.tool)) break history
      if (part.tool !== "code_symbol" || part.state.time.compacted !== undefined) continue
      const meta = part.state.metadata
      if (meta.matches !== 1 || meta.truncated !== false || meta.outputPath) continue
      const file: unknown = meta.symbolFile
      const version: unknown = meta.symbolRevision
      const from: unknown = meta.symbolStart
      const to: unknown = meta.symbolEnd
      const input: unknown = part.state.input.name
      if (typeof file !== "string" || !relative.test(file) ||
        typeof version !== "string" || !/^[a-f0-9]{12}$/.test(version) ||
        typeof from !== "number" || typeof to !== "number" ||
        !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < from ||
        typeof input !== "string" || input.length > 128 || !qualified.test(input)) continue
      const location = file + ":" + from + "-" + to
      const label = part.state.output.split("\n", 1)[0]!
      if (!label.startsWith(location + " ") || !label.includes(" " + input.split(".").at(-1) + " @")) continue
      const key = file + "\0" + input
      if (revisions.has(file) && revisions.get(file) !== version) continue
      revisions.set(file, version)
      if (symbols.has(key)) continue
      symbols.add(key)
      if (i > end || (summary.includes(file) && summary.includes(input))) continue
      const row = location + " " + input + " #" + version
      if (bytes + 1 + Buffer.byteLength(row) > 512) continue
      rows.push(row)
      bytes += 1 + Buffer.byteLength(row)
      if (rows.length === 5) break history
    }
  }
  return rows.length > 1 ? rows.join("\n") : ""
}
