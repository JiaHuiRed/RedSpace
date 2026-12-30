export const defaultAssistantName = "RedSpace"

export type AvatarSoul = {
  id: string
  name: string
  displayName: string
  avatar?: string
}

// 261008 Red 只解析用户保存的本地资源 key；Soul 中的 URL/文件路径绝不直接交给 img。
export function resolveSoulAvatar(
  id: string | undefined,
  soul: AvatarSoul | undefined,
  avatar: (key: string) => string,
) {
  const bound = soul?.id === id ? soul : undefined
  const key = bound?.avatar
  const candidate = id ? avatar(id) || (key && /^[a-z0-9][a-z0-9_-]*$/.test(key) ? avatar(key) : "") : ""
  return {
    name: bound?.displayName || bound?.name || id || "AI",
    src:
      candidate.length <= 256 * 1024 && /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(candidate)
        ? candidate
        : undefined,
  }
}

const SOUL_ID = /^[a-z0-9][a-z0-9_-]*$/

// 261210 Red Chat 身份与 Code Soul 的存储拆分后，两边的 ID 可能相同。Chat 的本机头像
// 覆盖改用 chat:<companionID>：':' 不属于 Soul ID 字符集，永远不会与 Code Soul 的键重叠。
export const CHAT_AVATAR_PREFIX = "chat:"

export function chatAvatarKey(companionID: string) {
  return `${CHAT_AVATAR_PREFIX}${companionID}`
}

// 头像覆盖的存储键：Code Soul 仍是 ID_PATTERN；Chat 键额外允许固定前缀。
export function isSoulAvatarKey(key: string) {
  if (SOUL_ID.test(key)) return true
  return key.startsWith(CHAT_AVATAR_PREFIX) && SOUL_ID.test(key.slice(CHAT_AVATAR_PREFIX.length))
}

export type SoulAvatarStore = {
  hasSoulAvatar: (id: string | undefined) => boolean
  soulAvatar: (id: string | undefined) => string
  setSoulAvatar: (id: string, value: string) => void
}

// 旧版本把 Chat 头像按 soulID 保存，拆分后同 ID 的 Code Soul 可能共用那个键。迁移只做一次：
// 知道旧 soulID 且 Chat 键尚未建立时，把旧键当前值（非空覆盖或空）落成 Chat 键的显式值；
// 之后（包括用户显式清空）不再读旧键，也不会在 Code 头像后来出现时被收养。
export function claimChatAvatar(store: SoulAvatarStore, companionID: string, legacySoulID: string | undefined) {
  if (!legacySoulID) return
  const key = chatAvatarKey(companionID)
  if (store.hasSoulAvatar(key)) return
  store.setSoulAvatar(key, store.soulAvatar(legacySoulID))
}
