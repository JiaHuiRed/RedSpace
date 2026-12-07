import { createSignal } from "solid-js"

export type AppearanceSnapshot = {
  chatBackground: string
  homeBackground: string
  wallpaperDim: number
}

const DEFAULT_APPEARANCE: AppearanceSnapshot = { chatBackground: "", homeBackground: "", wallpaperDim: 18 }

const [workspaceAppearanceState, setWorkspaceAppearanceState] = createSignal<AppearanceSnapshot>(DEFAULT_APPEARANCE)

export { setWorkspaceAppearanceState }

export const workspaceAppearance = workspaceAppearanceState

type WorkspaceSettingsActions = {
  notificationEnabled: (kind: "agent" | "permissions" | "errors") => boolean
  setDisplayName: (value: string) => void
  setAvatar: (value: string) => void
  setSoulAvatar: (id: string, value: string) => boolean
  setChatBackground: (value: string) => void
  setHomeBackground: (value: string) => void
  setWallpaperDim: (value: number) => void
}

// Assigned by the bridge under the real providers. Until it mounts (or in a
// provider-less shell) the chrome stays inert instead of fabricating saves.
export const workspaceSettingsActions: WorkspaceSettingsActions = {
  notificationEnabled: () => false,
  setDisplayName: () => {},
  setAvatar: () => {},
  setSoulAvatar: () => false,
  setChatBackground: () => {},
  setHomeBackground: () => {},
  setWallpaperDim: () => {},
}
