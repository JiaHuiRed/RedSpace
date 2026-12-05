import { expect, test } from "bun:test"
import type { AsyncStorage } from "@solid-primitives/storage"
import { createSettingsPlatform } from "./workspace-settings-platform"

// Desktop V2 runs without the V1 app shell; its settings need the same preload
// store V1 uses, not a separate localStorage copy. This pins that mapping.

function fakeBridge() {
  const data = new Map<string, string>()
  return {
    data,
    storeGet: async (name: string, key: string) => data.get(`${name}\u0000${key}`) ?? null,
    storeSet: async (name: string, key: string, value: string) => {
      data.set(`${name}\u0000${key}`, value)
    },
    storeDelete: async (name: string, key: string) => {
      data.delete(`${name}\u0000${key}`)
    },
    storeClear: async (name: string) => {
      for (const key of data.keys()) if (key.startsWith(`${name}\u0000`)) data.delete(key)
    },
    storeKeys: async (name: string) =>
      [...data.keys()].filter((key) => key.startsWith(`${name}\u0000`)).map((key) => key.slice(name.length + 1)),
    storeLength: async (name: string) =>
      [...data.keys()].filter((key) => key.startsWith(`${name}\u0000`)).length,
  }
}

test("desktop preload storage is the persistence backend", async () => {
  const bridge = fakeBridge()
  const platform = createSettingsPlatform(bridge)
  expect(platform.platform).toBe("desktop")
  const storage = platform.storage!("RedCode.global.dat") as AsyncStorage
  await storage.setItem("settings.v3", "value")
  expect(bridge.data.get("RedCode.global.dat\u0000settings.v3")).toBe("value")
  expect(await storage.getItem("settings.v3")).toBe("value")
  expect(await storage.getLength()).toBe(1)
  expect(await storage.key(0)).toBe("settings.v3")
  await storage.removeItem("settings.v3")
  expect(await storage.getItem("settings.v3")).toBeNull()
})

test("the web platform keeps the default localStorage path", () => {
  const platform = createSettingsPlatform(undefined)
  expect(platform.platform).toBe("web")
  expect(platform.storage).toBeUndefined()
})
