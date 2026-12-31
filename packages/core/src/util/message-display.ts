// V2 loads patches from the file review endpoint. Keep the display shape identical
// for history, individual refreshes and live updates without touching stored messages.
type DisplayInfo = { role: string; summary?: boolean | { diffs: readonly { patch?: string }[] } }

export function messageForDisplay<T extends DisplayInfo>(info: T): T {
  const summary = info.summary
  if (info.role !== "user" || !summary || typeof summary === "boolean" || !Array.isArray(summary.diffs)) return info
  if (summary.diffs.every((diff) => diff?.patch === "")) return info
  const diffs = summary.diffs.map((diff) => diff && diff.patch !== "" ? { ...diff, patch: "" } : diff)
  return { ...info, summary: { ...summary, diffs } }
}
