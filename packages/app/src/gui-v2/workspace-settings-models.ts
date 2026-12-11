import { createMemo } from "solid-js"
import { createStore } from "solid-js/store"
import { Persist, persisted } from "@/utils/persist"
import { modelPreferenceKey, type ModelVisibility } from "./session-model-preferences"

// Same persisted key as V1's ModelsProvider (context/models.tsx). V2 only
// edits the explicit visibility entries; untouched models keep sharing the
// store with V1 and every other saved field (recent/variant/chat) survives the
// round-trip because `persisted` merges defaults over the stored object.
type ModelEntry = {
  providerID: string
  modelID: string
  visibility: ModelVisibility
  favorite?: boolean
}

type ModelPreferenceStore = {
  user: ModelEntry[]
  recent?: unknown
  variant?: Record<string, string | undefined>
  chat?: Record<string, unknown>
}

export function createModelPreferences() {
  const [store, setStore, , ready] = persisted(
    Persist.global("model", ["model.v1"]),
    createStore<ModelPreferenceStore>({ user: [] }),
  )

  // Index only identifiers. Toggling an existing row leaves the index and other rows intact.
  const indices = createMemo(() => {
    const map = new Map<string, number>()
    store.user.forEach((entry, index) => map.set(modelPreferenceKey(entry.providerID, entry.modelID), index))
    return map
  })
  const indexOf = (providerID: string, modelID: string) => indices().get(modelPreferenceKey(providerID, modelID))
  const visibility = (providerID: string, modelID: string) => {
    const index = indexOf(providerID, modelID)
    return index === undefined ? undefined : store.user[index]?.visibility
  }

  const setVisibility = (providerID: string, modelID: string, visible: boolean) => {
    const next = visible ? "show" : "hide"
    const index = indexOf(providerID, modelID)
    if (index !== undefined) {
      if (store.user[index]?.visibility === next) return
      setStore("user", index, "visibility", next)
      return
    }
    setStore("user", store.user.length, { providerID, modelID, visibility: next })
  }

  return { ready, visibility, setVisibility }
}
