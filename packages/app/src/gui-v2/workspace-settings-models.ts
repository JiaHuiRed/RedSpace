import { createStore } from "solid-js/store"
import { Persist, persisted } from "@/utils/persist"

// Same persisted key as V1's ModelsProvider (context/models.tsx). V2 only
// edits the explicit visibility entries; untouched models keep sharing the
// store with V1 and every other saved field (recent/variant/chat) survives the
// round-trip because `persisted` merges defaults over the stored object.
export type ModelVisibility = "show" | "hide"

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

  const visibility = (providerID: string, modelID: string) =>
    store.user.find((entry) => entry.providerID === providerID && entry.modelID === modelID)?.visibility

  const setVisibility = (providerID: string, modelID: string, visible: boolean) => {
    const next = visible ? "show" : "hide"
    const index = store.user.findIndex((entry) => entry.providerID === providerID && entry.modelID === modelID)
    if (index >= 0) {
      if (store.user[index]?.visibility === next) return
      setStore("user", index, "visibility", next)
      return
    }
    setStore("user", store.user.length, { providerID, modelID, visibility: next })
  }

  return { ready, visibility, setVisibility }
}
