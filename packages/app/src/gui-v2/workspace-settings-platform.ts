import type { AsyncStorage } from "@solid-primitives/storage"
import type { Platform } from "@/context/platform"

// The V2 shell does not mount the V1 app shell, so it has no PlatformProvider.
// Settings only need the platform's persistence contract (and never the
// pickers/notifications): desktop keeps using the existing preload store, web
// keeps using localStorage through `persisted`'s default path. That is the same
// storage V1 reads, so both entry points see the user's real preferences.
type ElectronStoreBridge = {
  storeGet(name: string, key: string): Promise<string | null>
  storeSet(name: string, key: string, value: string): Promise<void>
  storeDelete(name: string, key: string): Promise<void> | void
  storeClear(name: string): Promise<void> | void
  storeKeys(name: string): Promise<string[]>
  storeLength(name: string): Promise<number>
}

function electronBridge(): ElectronStoreBridge | undefined {
  const api = (globalThis as { api?: Partial<ElectronStoreBridge> }).api
  if (!api) return
  if (typeof api.storeGet !== "function" || typeof api.storeSet !== "function") return
  if (typeof api.storeDelete !== "function" || typeof api.storeClear !== "function") return
  if (typeof api.storeKeys !== "function" || typeof api.storeLength !== "function") return
  return api as ElectronStoreBridge
}

function electronStorage(bridge: ElectronStoreBridge) {
  const cache = new Map<string, AsyncStorage>()
  return (name = "default.dat") => {
    const hit = cache.get(name)
    if (hit) return hit
    const api: AsyncStorage = {
      getItem: (key: string) => bridge.storeGet(name, key),
      setItem: async (key: string, value: string) => {
        await bridge.storeSet(name, key, value)
      },
      removeItem: async (key: string) => {
        await bridge.storeDelete(name, key)
      },
      clear: async () => {
        await bridge.storeClear(name)
      },
      key: async (index: number) => (await bridge.storeKeys(name))[index],
      getLength: () => bridge.storeLength(name),
      get length() {
        return api.getLength()
      },
    }
    cache.set(name, api)
    return api
  }
}

let platform: Platform | undefined

// Pure factory (also used by tests): the desktop bridge is an explicit input,
// so the cached production wrapper cannot leak between test files.
export function createSettingsPlatform(bridge: ElectronStoreBridge | undefined): Platform {
  return {
    platform: bridge ? "desktop" : "web",
    openLink(url) {
      window.open(url, "_blank")
    },
    back() {
      window.history.back()
    },
    forward() {
      window.history.forward()
    },
    restart: async () => {
      window.location.reload()
    },
    notify: async () => false,
    ...(bridge ? { storage: electronStorage(bridge) } : {}),
  }
}

export function workspaceSettingsPlatform(): Platform {
  if (platform) return platform
  platform = createSettingsPlatform(electronBridge())
  return platform
}
