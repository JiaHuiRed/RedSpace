import { createHash } from "node:crypto"

// Only names from this closed set may reach the flight recorder.
export const labels = [
  "baseline", "environment", "instruction", "handoff", "companion", "mcp", "skill", "soul",
  "system", "userSystem", "pluginOutput", "dynamicTail",
] as const
export type Label = typeof labels[number]
type Part = readonly [Label, string]
export type Sections = {
  bucket?: object
  labels: readonly Label[]
  tail: string[]
}

type Signature = { label: Label; digest: string }
// Reuse the session system cache lifetime. Keep only the last signatures
// for each model and runtime. A prepared but unsent request is never a baseline.
const previous = new WeakMap<object, Map<string, Signature[]>>()

export function measure(
  sections: Sections,
  baseline: string,
  system: readonly string[],
  userSystem: string | undefined,
  transformed: readonly string[],
) {
  const parts: Part[] = [
    ["baseline", baseline],
    ...system.map((text, index): Part => [sections.labels[index] ?? "system", text]),
    ...(userSystem ? [["userSystem", userSystem] as const] : []),
    ...transformed.map((text): Part => ["pluginOutput", text]),
    ...sections.tail.map((text): Part => ["dynamicTail", text]),
  ]
  const sizes = new Map<Label, number>()
  const signatures = parts.map(([label, text]) => {
    sizes.set(label, (sizes.get(label) ?? 0) + Buffer.byteLength(text))
    return { label, digest: createHash("sha256").update(text).digest("hex").slice(0, 24) }
  })
  const size = (label: Label) => sizes.get(label) ?? 0
  const bucket = sections.bucket
  return {
    bytes: {
      baselineBytes: size("baseline"),
      environmentBytes: size("environment"),
      instructionBytes: size("instruction") + size("handoff"),
      handoffBytes: size("handoff"),
      companionBytes: size("companion"),
      mcpBytes: size("mcp"),
      skillBytes: size("skill"),
      soulBytes: size("soul"),
      userSystemBytes: size("userSystem"),
      dynamicTailBytes: size("dynamicTail"),
    },
    sent(key: string) {
      if (!bucket) return
      const byModel = previous.get(bucket) ?? new Map<string, Signature[]>()
      previous.set(bucket, byModel)
      const before = byModel.get(key)
      byModel.set(key, signatures)
      if (!before) return
      for (let i = 0; i < Math.max(before.length, signatures.length); i++) {
        const a = before[i]
        const b = signatures[i]
        if (a?.label === b?.label && a?.digest === b?.digest) continue
        // Attribute removal to the missing block, not the block that moved up.
        if (!b || (a && before[i + 1]?.label === b.label && before[i + 1]?.digest === b.digest)) return a.label
        return b.label
      }
    },
  }
}
