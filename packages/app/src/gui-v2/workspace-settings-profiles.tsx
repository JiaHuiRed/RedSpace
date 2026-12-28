import { createMemo, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/context/language"
import { useSettings } from "@/context/settings"
import { pathKey } from "@/utils/path-key"
import { defaultAssistantName } from "@/utils/soul-avatar"
import { prepareSoulAvatar } from "@/utils/soul-avatar-image"
import { t } from "./strings"
import { SettingsGroup } from "./workspace-settings-ui"

export function SettingsProfiles(props: { workspace?: string; directory?: string }) {
  const settings = useSettings()
  const saved = createMemo(() => settings.personalization.savedCodeAvatars())
  return (
    <SettingsGroup scope="local" title={t("settings.profile.title")}
      description={props.workspace ? t("settings.profile.hint") : undefined}>
      <ProfileRow kind="user" saved={saved()} />
      <ProfileRow kind="assistant" saved={saved()} />
      <Show when={props.workspace} keyed>
        {(key) => <ProfileRow kind="workspace" workspace={key} directory={props.directory} saved={saved()} />}
      </Show>
    </SettingsGroup>
  )
}

function ProfileRow(props: {
  kind: "user" | "assistant" | "workspace"
  workspace?: string
  directory?: string
  saved?: { id: string; src: string }[]
}) {
  const language = useLanguage()
  const settings = useSettings()
  const user = props.kind === "user"
  const profile = user ? settings.userProfile : settings.assistantProfile
  const label = t(`settings.profile.${props.kind}`)
  const name = () => profile.displayName(props.workspace)
  const avatar = () => profile.avatar(props.workspace)
  const placeholder = () => user ? t("reader.user")
    : props.workspace ? settings.assistantProfile.resolve().name : defaultAssistantName
  const preview = () => avatar() || (props.workspace && settings.assistantProfile.avatar())
  const [state, set] = createStore({ busy: false, gallery: false, failed: false })
  const disabled = () => state.busy || !settings.ready() || !settings.mediaReady()
  let fileInput!: HTMLInputElement
  let galleryButton: HTMLButtonElement | undefined
  let mounted = true
  onCleanup(() => { mounted = false })

  function choose(src: string) {
    profile.setAvatar(src, props.workspace)
    if (state.gallery) galleryButton?.focus()
    set({ gallery: false, failed: false })
  }

  async function upload(file?: File) {
    if (!file || disabled()) return
    set({ busy: true, failed: false })
    try {
      const src = user ? await readUserAvatar(file) : await prepareSoulAvatar(file)
      if (mounted) choose(src)
    } catch {
      if (mounted) set("failed", true)
    } finally {
      if (mounted) set("busy", false)
    }
  }

  return (
    <div class="gui-v2-settings-row gui-v2-profile" data-profile={props.kind} data-component="settings-row" data-settings-search-title={label}>
      <button type="button" class="gui-v2-settings-avatar" disabled={disabled()} onClick={() => fileInput.click()}
        aria-label={`${label} · ${t("settings.profile.upload")}`}>
        <Show when={preview()} fallback={Array.from(name().trim() || placeholder())[0]}>
          {(src) => <img src={src()} alt="" />}
        </Show>
      </button>
      <label class="gui-v2-profile-name">
        <span class="gui-v2-settings-row-label">
          {label}
          <Show when={props.directory}>
            {(dir) => <small title={dir()}>{pathKey(dir()).split("/").at(-1)}</small>}
          </Show>
        </span>
        <input type="text" class="gui-v2-settings-input" aria-label={label} maxlength="32" spellcheck={false}
          disabled={!settings.ready()} value={name()} placeholder={placeholder()}
          onInput={(event) => profile.setDisplayName(event.currentTarget.value, props.workspace)}
          onBlur={() => { if (name() !== name().trim()) profile.setDisplayName(name().trim(), props.workspace) }} />
      </label>
      <div class="gui-v2-settings-avatar-row">
        <input ref={fileInput} type="file" hidden aria-label={label}
          accept={user ? "image/png,image/jpeg,image/webp,image/gif" : "image/png,image/jpeg,image/webp"}
          onChange={(event) => {
            void upload(event.currentTarget.files?.[0])
            event.currentTarget.value = ""
          }} />
        <button type="button" class="gui-v2-settings-button" disabled={disabled()} onClick={() => fileInput.click()}>
          {t("settings.profile.upload")}
        </button>
        <Show when={props.saved?.length}>
          <button ref={galleryButton} type="button" class="gui-v2-settings-button" disabled={disabled()}
            aria-expanded={state.gallery} onClick={() => set("gallery", !state.gallery)}>
            {t("settings.profile.saved")}
          </button>
        </Show>
        <Show when={avatar()}>
          <button type="button" class="gui-v2-settings-link" disabled={disabled()} onClick={() => choose("")}>
            {props.workspace ? t("settings.profile.reset") : language.t("settings.general.action.remove")}
          </button>
        </Show>
      </div>
      <Show when={state.gallery}>
        <div class="gui-v2-profile-gallery" role="group" aria-label={t("settings.profile.saved")}>
          <For each={props.saved}>
            {(item) => (
              <button type="button" class="gui-v2-settings-avatar" title={item.id} aria-label={item.id}
                aria-pressed={item.src === avatar()} disabled={disabled()} onClick={() => choose(item.src)}>
                <img src={item.src} alt="" />
              </button>
            )}
          </For>
        </div>
      </Show>
      <Show when={state.failed}>
        <small class="gui-v2-settings-note" role="alert" data-tone="warn">
          {user ? language.t("common.requestFailed") : t("settings.profile.invalid")}
        </small>
      </Show>
    </div>
  )
}

// Keep the existing user profile formats, including animated GIFs.
function readUserAvatar(file: File) {
  return new Promise<string>((resolve, reject) => {
    if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(file.type)) return reject()
    const reader = new FileReader()
    reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject()
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}
