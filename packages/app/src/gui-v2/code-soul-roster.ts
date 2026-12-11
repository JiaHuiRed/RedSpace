/**
 * The server lists Code Souls only: companion Souls live in their own archive and
 * never appear in `soul.list`. The picker/settings/office just keep one row per
 * non-empty ID; a companion profile with the same ID does not remove a Code Soul.
 */
export function codeSoulRoster<T extends { id: string }>(souls: readonly T[]) {
  const seen = new Set<string>()
  return souls.filter((soul) => {
    if (!soul.id || seen.has(soul.id)) return false
    seen.add(soul.id)
    return true
  })
}
