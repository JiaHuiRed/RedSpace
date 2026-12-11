import { describe, expect, test } from "bun:test"
import { chatAvatarKey, claimChatAvatar, isSoulAvatarKey, resolveSoulAvatar, type SoulAvatarStore } from "./soul-avatar"

const images: Record<string, string> = {
  inventor: "data:image/png;base64,AAAA",
  writer: "data:image/png;base64,BBBB",
  portrait: "data:image/png;base64,CCCC",
}
const avatar = (key: string) => images[key] ?? ""
const inventor = { id: "inventor", name: "Inventor", displayName: "Iris" }
const writer = { id: "writer", name: "Writer", displayName: "Willow" }

describe("session Soul avatars", () => {
  test("arbitrary Soul IDs resolve to independent local images", () => {
    expect(resolveSoulAvatar("inventor", inventor, avatar)).toEqual({ name: "Iris", src: images.inventor })
    expect(resolveSoulAvatar("writer", writer, avatar)).toEqual({ name: "Willow", src: images.writer })
  })

  test("never borrows another Soul's name or the future default", () => {
    expect(resolveSoulAvatar("inventor", writer, avatar)).toEqual({ name: "inventor", src: images.inventor })
    expect(resolveSoulAvatar(undefined, writer, avatar)).toEqual({ name: "AI", src: undefined })
  })

  test("missing registry entries retain their pinned ID without choosing another Soul", () => {
    expect(resolveSoulAvatar("missing", undefined, avatar)).toEqual({ name: "missing", src: undefined })
  })

  test("only resolves logical avatar keys from the controlled local map", () => {
    const custom = { id: "custom", name: "Custom", displayName: "C", avatar: "portrait" }
    expect(resolveSoulAvatar("custom", custom, avatar).src).toBe(images.portrait)
    for (const key of ["https://example.invalid/photo.png", "C:\\secret.png", "../portrait"]) {
      expect(resolveSoulAvatar("custom", { ...custom, avatar: key }, () => "").src).toBeUndefined()
    }
  })

  test("rejects uncontrolled or oversized media even if a store is tampered with", () => {
    for (const value of ["https://example.invalid/a", "data:image/svg+xml;base64,AAAA", `data:image/png;base64,${"A".repeat(256 * 1024)}`]) {
      expect(resolveSoulAvatar("inventor", inventor, () => value).src).toBeUndefined()
    }
  })
})

function avatarStore(values: Record<string, string>): SoulAvatarStore {
  return {
    hasSoulAvatar: (id) => id !== undefined && Object.hasOwn(values, id),
    soulAvatar: (id) => (id ? values[id] ?? "" : ""),
    setSoulAvatar: (id, value) => {
      values[id] = value
    },
  }
}

// 261210 Red 存储拆分后 Chat 与 Code Soul 的 ID 可能相同，头像覆盖必须分域并只迁移一次。
describe("Chat avatar scoping", () => {
  test("the Chat key uses a namespace a Code Soul ID can never take", () => {
    expect(chatAvatarKey("companion-1")).toBe("chat:companion-1")
    expect(isSoulAvatarKey("chat:companion-1")).toBe(true)
    expect(isSoulAvatarKey("companion-1")).toBe(true)
    expect(isSoulAvatarKey("Chat:companion-1")).toBe(false)
    expect(isSoulAvatarKey("chat:")).toBe(false)
    expect(isSoulAvatarKey("__proto__")).toBe(false)
  })

  test("copies the legacy Soul-ID override once and then ignores later Code changes", () => {
    const values: Record<string, string> = { "shared-soul": "data:image/png;base64,OLD" }
    const store = avatarStore(values)
    claimChatAvatar(store, "companion-1", "shared-soul")
    expect(values[chatAvatarKey("companion-1")]).toBe("data:image/png;base64,OLD")
    values["shared-soul"] = "data:image/png;base64,CODE"
    claimChatAvatar(store, "companion-1", "shared-soul")
    expect(values[chatAvatarKey("companion-1")]).toBe("data:image/png;base64,OLD")
  })

  // 旧键为空时也要把 Chat 键建出来；否则之后给同 ID 的 Code Soul 换头像会被当成旧值收养。
  test("establishes an empty Chat key when no legacy override exists", () => {
    const values: Record<string, string> = {}
    const store = avatarStore(values)
    claimChatAvatar(store, "companion-1", "shared-soul")
    expect(Object.hasOwn(values, chatAvatarKey("companion-1"))).toBe(true)
    expect(values[chatAvatarKey("companion-1")]).toBe("")
    values["shared-soul"] = "data:image/png;base64,LATER"
    claimChatAvatar(store, "companion-1", "shared-soul")
    expect(values[chatAvatarKey("companion-1")]).toBe("")
  })

  test("an established Chat key never reads or rewrites the legacy key", () => {
    claimChatAvatar(
      {
        hasSoulAvatar: () => true,
        soulAvatar: () => {
          throw new Error("legacy key must not be read once the Chat key exists")
        },
        setSoulAvatar: () => {
          throw new Error("the Chat key must not be rewritten")
        },
      },
      "companion-1",
      "shared-soul",
    )
  })

  test("an unknown legacy Soul ID leaves the Chat key unestablished", () => {
    const values: Record<string, string> = {}
    claimChatAvatar(avatarStore(values), "companion-1", undefined)
    expect(Object.hasOwn(values, chatAvatarKey("companion-1"))).toBe(false)
  })
})
