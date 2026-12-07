import { createSignal } from "solid-js"

// The rail foot and the settings dialog are rendered by the same module that
// owns the V1 provider stack, but the foot is always mounted. Keep its reactive
// state in module signals so the always-mounted chrome never has to call a
// context hook (navigation tests render the rail without those providers).
export type SidebarScheme = "system" | "light" | "dark"
export type StoredColorScheme = SidebarScheme | "cream" | "green" | "deepblue"

// Labels come from the app dictionaries (theme.scheme.*); keeping only the
// values here avoids a second translation table.
export const SIDEBAR_SCHEMES: ReadonlyArray<SidebarScheme> = ["system", "light", "dark"]

export type ThemeSnapshot = {
  scheme: StoredColorScheme
  themeId: string
  themes: ReadonlyArray<{ id: string; name: string }>
}

export type AppearanceSnapshot = {
  chatBackground: string
  homeBackground: string
  wallpaperDim: number
  // Mirrors of values the terminal needs outside the provider tree. The rail
  // bridge owns these writes, so readers stay reactive to settings.v3.
  fontSize: number
  terminalFont: string
}

const DEFAULT_THEME: ThemeSnapshot = { scheme: "system", themeId: "oc-2", themes: [] }
const DEFAULT_APPEARANCE: AppearanceSnapshot = {
  chatBackground: "",
  homeBackground: "",
  wallpaperDim: 18,
  fontSize: 14,
  terminalFont: "",
}

const [workspaceThemeState, setWorkspaceThemeState] = createSignal<ThemeSnapshot>(DEFAULT_THEME)
const [workspaceAppearanceState, setWorkspaceAppearanceState] = createSignal<AppearanceSnapshot>(DEFAULT_APPEARANCE)

export { setWorkspaceThemeState, setWorkspaceAppearanceState }

export const workspaceTheme = workspaceThemeState
export const workspaceAppearance = workspaceAppearanceState

// V1 plays one sound per channel: completion, permission prompts and errors.
// The V2 event stream mounts outside the settings island, so both the lookup of
// the configured id and playback go through the bridge.
export type WorkspaceSoundKind = "agent" | "permissions" | "errors"

type WorkspaceSettingsActions = {
  notificationEnabled: (kind: "agent" | "permissions" | "errors") => boolean
  setScheme: (scheme: SidebarScheme) => void
  setTheme: (themeID: string) => void
  // Theme ids come from the Vite theme glob; only the appearance pane asks
  // for them, so shells that never open settings never touch that loader.
  loadThemes: () => void
  setDisplayName: (value: string) => void
  setAvatar: (value: string) => void
  setSoulAvatar: (id: string, value: string) => boolean
  // Local avatar image for a soul, or "" when none is set on this machine.
  soulAvatar: (id: string | undefined) => string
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
  setScheme: () => {},
  setTheme: () => {},
  loadThemes: () => {},
  setDisplayName: () => {},
  setAvatar: () => {},
  setSoulAvatar: () => false,
  soulAvatar: () => "",
  setChatBackground: () => {},
  setHomeBackground: () => {},
  setWallpaperDim: () => {},
  soundFor: () => undefined,
  playSound: () => {},
}
