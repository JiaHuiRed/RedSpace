// Tool wrappers can resolve normally even when a program timed out or a desktop
// action has no verified effect. Neither is a successful receipt for recovery or timing.
export function toolReceipt(metadata?: Record<string, unknown>) {
  if (metadata?.isError === true || metadata?.timedOut === true) return "failed"
  if (metadata?.blocked === true || metadata?.unavailable === true) return "blocked"
  if (metadata?.exit === null || (typeof metadata?.exit === "number" && metadata.exit !== 0)) return "failed"
  const desktop = metadata?.computer as { outcome?: string } | undefined
  switch (desktop?.outcome) {
    case "blocked":
    case "cancelled":
    case "boundary":
      return "blocked"
    case "changed":
    case "unchanged":
    case "uncertain":
      return "failed"
    default:
      return "completed"
  }
}
