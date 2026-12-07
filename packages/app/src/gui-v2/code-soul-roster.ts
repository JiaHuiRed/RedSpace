/** The same eligibility as first-send Code creation: companion Souls are Chat-only. */
export function codeSoulRoster<T extends { id: string }>(souls: readonly T[], companionIDs: ReadonlySet<string>) {
  const seen = new Set<string>()
  return souls.filter((soul) => {
    if (!soul.id || companionIDs.has(soul.id) || seen.has(soul.id)) return false
    seen.add(soul.id)
    return true
  })
}
