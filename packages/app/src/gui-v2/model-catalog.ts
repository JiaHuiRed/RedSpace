import { canSuggestWith, sameSuggestionProvider, suggestionEffort } from "@redcode-ai/core/composer-suggestion-policy"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import type { ModelEffortPickerLabels, PickerModel, PickerProvider } from "@/components/model-effort-picker-view"
import type { PickerModelKey } from "@/utils/model-picker"
import { modelHidden, readModelVisibility } from "./session-model-preferences"
import { sessionModelT } from "./session-model.strings"

export type CatalogModel = PickerModel & { variants: string[] }

// 工程设置与输入框共用项目的可见目录；选择和保存仍归各自的宿主。
export async function readModelCatalog(
  client: OpencodeClient,
  directory?: string,
  signal?: AbortSignal,
  purpose?: "composer-suggestion",
) {
  const [{ data }, visibility, configs] = await Promise.all([
    client.config.providers({ directory }, { throwOnError: true, signal }),
    readModelVisibility(),
    purpose === "composer-suggestion"
      ? Promise.all([
          client.config.get({ directory }, { throwOnError: true, signal }),
          client.global.config.get({ throwOnError: true, signal }),
        ])
      : undefined,
  ])
  const providers: PickerProvider[] = []
  const models: CatalogModel[] = []
  for (const provider of data.providers) {
    if (configs && !sameSuggestionProvider(provider.id, configs[0].data, configs[1].data)) continue
    const start = models.length
    for (const model of Object.values(provider.models)) {
      if (modelHidden(visibility, provider.id, model.id)) continue
      if (purpose === "composer-suggestion" && !canSuggestWith(model)) continue
      const variants = Object.entries(model.variants ?? {})
        .filter(([, value]) => purpose !== "composer-suggestion" || suggestionEffort(value))
        .map(([key]) => key)
      models.push({
        providerID: provider.id,
        id: model.id,
        name: model.name || model.id,
        cost: model.cost,
        variants,
      })
    }
    if (models.length > start) {
      providers.push({ id: provider.id, name: provider.name || provider.id, source: provider.source })
    }
  }
  return { providers, models, defaults: data.default }
}

export const recentModelsKey = (serverKey?: string) => serverKey && `RedCode.gui-v2.models.recent:${serverKey}`

export function recentModels(key: string | undefined): PickerModelKey[] {
  if (!key) return []
  try {
    const items: unknown = JSON.parse(localStorage.getItem(key) ?? "[]")
    return Array.isArray(items)
      ? items.filter((m) => m && typeof m.providerID === "string" && typeof m.modelID === "string")
      : []
  } catch {
    return []
  }
}

export const pickerLabels = (): ModelEffortPickerLabels => ({
  recommended: sessionModelT("provider.recommended"),
  custom: sessionModelT("provider.custom"),
  recent: sessionModelT("section.recent"),
  allProviders: sessionModelT("section.allProviders"),
  manage: sessionModelT("action.manage"),
  connect: sessionModelT("action.connect"),
  selectTitle: sessionModelT("title.select"),
  models: sessionModelT("section.models"),
  empty: sessionModelT("section.empty"),
  defaultModel: sessionModelT("action.default"),
  effort: sessionModelT("effort.label"),
  variantTitle: sessionModelT("effort.title"),
  free: sessionModelT("tag.free"),
  latest: sessionModelT("tag.latest"),
})
