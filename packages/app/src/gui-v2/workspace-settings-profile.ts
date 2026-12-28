import { createSignal } from "solid-js"
import { pathKey } from "@/utils/path-key"
import { defaultAssistantName, resolveSoulAvatar, type AvatarSoul } from "@/utils/soul-avatar"

// Reader-side profile projection. The settings island (workspace-settings.tsx)
// is the only writer: it mirrors the real V1 `settings.v3` store and its media
// file into these signals. The transcript can read them without mounting the
// settings providers, and without re-reading persisted storage on every render.
export type WorkspaceProfile = {
  displayName: string
  avatar: string
}

const [workspaceProfileState, setWorkspaceProfileState] = createSignal<WorkspaceProfile>({
  displayName: "",
  avatar: "",
})

export function setWorkspaceProfile(next: WorkspaceProfile) {
  const current = workspaceProfileState()
  if (current.displayName === next.displayName && current.avatar === next.avatar) return
  setWorkspaceProfileState(next)
}

export const workspaceProfile = {
  data: workspaceProfileState,
  displayName: () => workspaceProfileState().displayName,
  avatar: () => workspaceProfileState().avatar,
}

export type WorkspaceAssistant = { name: string; src?: string }

export function assistantWorkspace(serverKey: string, directory: string) {
  const path = pathKey(directory)
  return JSON.stringify([serverKey, /^(?:[A-Za-z]:\/|\/\/)/.test(path) ? path.toLowerCase() : path])
}

type AssistantResolver = (id: string | undefined, soul: AvatarSoul | undefined, workspace?: string) => WorkspaceAssistant

// Before the island mounts the Soul summary can supply a name, but there is no local avatar store.
const fallbackAssistant: AssistantResolver = (id, soul) =>
  id || soul ? resolveSoulAvatar(id, soul, () => "") : { name: defaultAssistantName }

// Held in a signal, not a plain module variable: the reader may render before
// SettingsBridge mounts. When the bridge arrives and installs the real
// resolver, every reader that called workspaceAssistant re-runs and starts
// tracking the underlying settings store.
const [assistantResolver, setAssistantResolverSignal] = createSignal<AssistantResolver>(fallbackAssistant)

export function setWorkspaceAssistantResolver(resolver: AssistantResolver | undefined) {
  setAssistantResolverSignal(() => resolver ?? fallbackAssistant)
}

// Lightweight reader for transcript turns. Call it inside the reader's reactive
// scope (JSX/memo): the resolver signal is tracked here, and the real resolver
// reads `settings.personalization.soulAvatar` through the settings store, so
// the value updates reactively. No network, no per-row storage.
export function workspaceAssistant(id?: string, soul?: AvatarSoul, workspace?: string): WorkspaceAssistant {
  return assistantResolver()(id, soul, workspace)
}
