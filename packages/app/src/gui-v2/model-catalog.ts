import { canSuggestWith, suggestionEffort } from "@redcode-ai/core/composer-suggestion-policy"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import type { ModelEffortPickerLabels, PickerModel, PickerProvider } from "@/components/model-effort-picker-view"
import type { PickerModelKey } from "@/utils/model-picker"
import { createEffect, createSignal, onCleanup, onMount, type Accessor } from "solid-js"
import { loadProviderCatalog, loadReaderProviders } from "./reader-insights"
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
  // 与消息头/输入框的显示名共用一份 60s 目录缓存，避免同目录重复打 /config/providers。
  const [data, visibility] = await Promise.all([
    loadProviderCatalog(client, directory ?? "", false, purpose, signal),
    readModelVisibility(),
  ])
  const providers: PickerProvider[] = []
  const models: CatalogModel[] = []
  for (const provider of data?.providers ?? []) {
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
  return { providers, models, defaults: data?.default }
}

/**
 * 输入框和额度提示一起读取模型名与供应商名，不依赖用户先打开模型选择器。
 * 复用 reader-insights 的 60s TTL 目录缓存与在途去重；设置保存后共享缓存失效并重读。
 */
export function createModelLabels(
  client: OpencodeClient,
  directory: string | undefined,
  providerID: () => string | undefined,
  modelID: () => string | undefined,
) {
  const [labels, setLabels] = createSignal<{ provider: string; model?: string }>()
  const [revision, setRevision] = createSignal(0)
  const dir = directory ?? ""
  onMount(() => {
    const refresh = () => setRevision((n) => n + 1)
    window.addEventListener("gui-v2:catalog-changed", refresh)
    onCleanup(() => window.removeEventListener("gui-v2:catalog-changed", refresh))
  })
  createEffect(() => {
    revision()
    const provider = providerID()
    const id = modelID()
    setLabels(undefined)
    if (!provider || !id || typeof client.config?.providers !== "function") return
    let alive = true
    onCleanup(() => {
      alive = false
    })
    void loadReaderProviders(client, dir).then((providers) => {
      if (!alive) return
      const entry = providers?.find((p) => p.id === provider)
      if (entry) setLabels({ provider: entry.name || provider, model: entry.models[id]?.name })
    })
  })
  return labels
}

export function createModelDisplayName(...args: Parameters<typeof createModelLabels>): Accessor<string | undefined> {
  const labels = createModelLabels(...args)
  return () => labels()?.model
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
