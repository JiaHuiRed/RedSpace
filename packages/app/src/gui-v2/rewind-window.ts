import type { SessionFeedRow } from "./session-feed"

// An absent boundary is not a license to treat an older page as the reverted suffix.
// Likewise an incomplete newer side cannot prove this is the final user turn.
export function rewindSuccessor(
  rows: readonly SessionFeedRow[],
  boundaryID: string | undefined,
  targetID: string,
  newer: boolean,
  rewindable: (row: SessionFeedRow) => boolean,
): { next?: SessionFeedRow } | undefined {
  const boundary = rows.findIndex((row) => row.info.id === boundaryID)
  const target = rows.findIndex((row) => row.info.id === targetID)
  if (boundary < 0 || target < boundary || !rewindable(rows[target]!)) return
  const next = rows.slice(target + 1).find((row) => row.info.role === "user")
  if (next || !newer) return { next }
}
