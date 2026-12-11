// V2 模型选择器读取 V1 的模型可见性偏好：与 V1 ModelsProvider 共用同一个持久化键
// （RedCode.global.dat:model）。设置页保存后发 gui-v2:catalog-changed，选择器据此重读，
// 不在 V2 里另建一份偏好。
const STORAGE = "RedCode.global.dat"
const KEY = "model"

type ElectronBridge = {
  storeGet?: (name: string, key: string) => Promise<string | null>
}

type ModelEntry = {
  providerID?: unknown
  modelID?: unknown
  visibility?: unknown
}

export type ModelVisibility = "show" | "hide"

export const modelPreferenceKey = (providerID: string, modelID: string) => `${providerID}\u0000${modelID}`

async function readValue() {
  const bridge = (globalThis as { api?: ElectronBridge }).api
  if (typeof bridge?.storeGet === "function") {
    try {
      return await bridge.storeGet(STORAGE, KEY)
    } catch {
      return null
    }
  }
  try {
    return localStorage.getItem(`${STORAGE}:${KEY}`)
  } catch {
    return null
  }
}

export async function readModelVisibility(): Promise<Map<string, ModelVisibility>> {
  const raw = await readValue()
  if (!raw) return new Map()
  try {
    const parsed: unknown = JSON.parse(raw)
    const user = (parsed as { user?: unknown } | null)?.user
    if (!Array.isArray(user)) return new Map()
    const visibility = new Map<string, ModelVisibility>()
    for (const item of user) {
      if (!item || typeof item !== "object") continue
      const { providerID, modelID, visibility: state } = item as ModelEntry
      if (typeof providerID !== "string" || typeof modelID !== "string") continue
      if (state !== "show" && state !== "hide") continue
      visibility.set(modelPreferenceKey(providerID, modelID), state)
    }
    return visibility
  } catch {
    return new Map()
  }
}

export const modelHidden = (visibility: Map<string, ModelVisibility>, providerID: string, modelID: string) =>
  visibility.get(modelPreferenceKey(providerID, modelID)) === "hide"
