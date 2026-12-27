export type PickerModelKey = { providerID: string; modelID: string }

export const popularProviders = [
  "opencode-go",
  "anthropic",
  "github-copilot",
  "openai",
  "google",
  "openrouter",
  "vercel",
]

export const isFreeModel = (providerID: string, cost: { input: number } | undefined) =>
  providerID === "redcode" && cost?.input === 0

export function modelWithEffort(label: string, variant?: string) {
  return variant && variant !== "default" ? `${label} · ${variant}` : label
}

/** 全量选择对话框把可见的最近模型排在前面。旧存档可能含重复的最近记录。 */
export function mergeRecentItems<T>(recents: T[], models: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const item of recents) {
    const id = key(item)
    if (seen.has(id)) continue
    seen.add(id)
    out.push(item)
  }
  return [...out, ...models.filter((model) => !seen.has(key(model)))]
}

export const RECENT_LIMIT = 5

/** 全局时间顺序不变，但各供应商分别淘汰自己的旧记录。沿用旧存档的键结构。 */
export function recordRecentModel(history: readonly PickerModelKey[], picked: PickerModelKey): PickerModelKey[] {
  const seen = new Set([picked.modelID])
  return [
    picked,
    ...history.filter(({ providerID, modelID }) => {
      if (providerID !== picked.providerID) return true
      if (seen.has(modelID) || seen.size >= RECENT_LIMIT) return false
      seen.add(modelID)
      return true
    }),
  ]
}

export function recentProviderIDs(history: readonly PickerModelKey[], connected: ReadonlySet<string>, current?: string) {
  const ids = new Set<string>()
  if (current && connected.has(current)) ids.add(current)
  for (const { providerID } of history) {
    if (connected.has(providerID)) ids.add(providerID)
    if (ids.size === RECENT_LIMIT) break
  }
  return [...ids]
}

export function recentModelsFirst<T extends { id: string }>(
  visible: T[],
  history: readonly PickerModelKey[],
  providerID: string,
  current?: PickerModelKey,
) {
  const byID = new Map(visible.map((m) => [m.id, m]))
  const picks = current?.providerID === providerID ? [current, ...history] : history
  const recent = picks.flatMap((key) => {
    const model = key.providerID === providerID && byID.get(key.modelID)
    return model ? [model] : []
  })
  return mergeRecentItems(recent, visible, (model) => model.id)
}

/** 供应商飞出层的「全部供应商」排序：常用清单在前列表内保持相对顺序，其余按名称。 */
export function popularFirstProviders<P extends { id: string; name: string }>(providers: readonly P[]): P[] {
  const rank = (id: string) => {
    const index = popularProviders.indexOf(id)
    return index === -1 ? popularProviders.length : index
  }
  return [...providers].sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name))
}
