import { createSignal } from "solid-js"

export type AppearanceSnapshot = {
  chatBackground: string
  homeBackground: string
  wallpaperDim: number
  readerContrast?: boolean
  detailedUsage?: boolean
  // Mirrors of values the terminal needs outside the provider tree. The rail
  // bridge owns these writes, so readers stay reactive to settings.v3.
  fontSize: number
  terminalFont: string
}

const DEFAULT_APPEARANCE: AppearanceSnapshot = {
  chatBackground: "",
  homeBackground: "",
  wallpaperDim: 18,
  fontSize: 14,
  terminalFont: "",
}

const [workspaceAppearanceState, setWorkspaceAppearanceState] = createSignal<AppearanceSnapshot>(DEFAULT_APPEARANCE)

export { setWorkspaceAppearanceState }

export const workspaceAppearance = workspaceAppearanceState
export const [workspaceLastSoul, setWorkspaceLastSoul] = createSignal<(key: string) => string>()

// V1 plays one sound per channel: completion, permission prompts and errors.
// The V2 event stream mounts outside the settings island, so both the lookup of
// the configured id and playback go through the bridge.
export type WorkspaceSoundKind = "agent" | "permissions" | "errors"

type WorkspaceSettingsActions = {
  notificationEnabled: (kind: "agent" | "permissions" | "errors") => boolean
  setDisplayName: (value: string) => void
  setAvatar: (value: string) => void
  setSoulAvatar: (id: string, value: string) => boolean
  // Local avatar image for a soul, or "" when none is set on this machine.
  soulAvatar: (id: string | undefined) => string
  // Chat 头像建键时把旧 soulID 键下的当前值快照进来（只建一次）；设置桥未挂载时不动作。
  claimChatAvatar: (companionID: string, legacySoulID: string | undefined) => void
  setLastSoul: (id: string, workspace: string) => void
  setChatBackground: (value: string) => void
  setHomeBackground: (value: string) => void
  setWallpaperDim: (value: number) => void
  // Id to play for a channel, or undefined when that channel is switched off.
  soundFor: (kind: WorkspaceSoundKind) => string | undefined
  playSound: (id: string) => void
}

// Assigned by the bridge under the real providers. Until it mounts (or in a
// provider-less shell) the chrome stays inert instead of fabricating saves.
export const workspaceSettingsActions: WorkspaceSettingsActions = {
  notificationEnabled: () => false,
  setDisplayName: () => {},
  setAvatar: () => {},
  setSoulAvatar: () => false,
  soulAvatar: () => "",
  claimChatAvatar: () => {},
  setLastSoul: () => {},
  setChatBackground: () => {},
  setHomeBackground: () => {},
  setWallpaperDim: () => {},
  soundFor: () => undefined,
  playSound: () => {},
}
