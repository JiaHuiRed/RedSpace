export type SettingSearchEntry<Section> = {
  section: Section
  title: string
  pane: string
  aliases?: string
  row?: boolean
}

function normalized(value: string) {
  return value.normalize("NFKC").toLowerCase().trim()
}

export function findSettings<Section>(query: string, entries: readonly SettingSearchEntry<Section>[]) {
  const words = normalized(query).split(/\s+/).filter(Boolean)
  if (!words.length) return []
  const seen = new Set<string>()
  return entries
    .filter((entry) => {
      const identity = `${entry.section}:${entry.title}`
      const haystack = normalized([entry.title, entry.pane, entry.aliases].filter(Boolean).join(" "))
      if (!words.every((word) => haystack.includes(word)) || seen.has(identity)) return false
      seen.add(identity)
      return true
    })
    .sort((a, b) => {
      const score = (entry: SettingSearchEntry<Section>) => {
        const title = normalized(entry.title)
        if (title === normalized(query)) return 0
        return words.every((word) => title.includes(word)) ? 1 : 2
      }
      return score(a) - score(b)
    })
}
