import { ReminderSettingsPanel } from "@/components/settings-reminders"
import type { DesktopLifecycle, DesktopUpdate } from "./desktop-lifecycle"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { ThemeProvider, useTheme } from "@redcode-ai/ui/theme/context"
import { useLanguage } from "@/context/language"
import { SettingsProvider, useSettings } from "@/context/settings"
import { resolveSoulAvatar } from "@/utils/soul-avatar"
import { createEffect, createSignal, For, Match, onCleanup, onMount, Show, Switch } from "solid-js"
import {
  SIDEBAR_SCHEMES,
  setWorkspaceAppearanceState,
  setWorkspaceThemeState,
  workspaceAppearance,
  workspaceSettingsActions,
  workspaceTheme,
  type SidebarScheme,
} from "./workspace-settings-state"
import { setWorkspaceAssistantResolver, setWorkspaceProfile, workspaceProfile } from "./workspace-settings-profile"
import { ModelsSection, ProvidersSection } from "./workspace-settings-providers"
import { MusicIcon, musicLabels } from "./music-panel"
import { t } from "./strings"
import { SettingsCode } from "./workspace-settings-code"
import { SettingsKeys } from "./workspace-settings-keys"
import { SettingsSouls } from "./workspace-settings-souls"
import { SettingsFiles } from "./workspace-settings-files"
import { setWorkspaceKeybinds } from "./workspace-shortcuts"
import { SettingsButton, SettingsGroup, SettingsPanel, SettingsRow, SettingsSelect } from "./workspace-settings-ui"
import "./workspace-settings.css"

export type WorkspaceSettingsSection =
  "general" | "appearance" | "providers" | "models" | "code" | "keys" | "souls" | "files" | "reminders" | "advanced"

const SETTINGS_SECTIONS = [
  { value: "general", label: "settings.tab.general", icon: "settings-gear" },
  { value: "appearance", label: "settings.appearance.title", icon: "photo" },
  { value: "providers", label: "settings.providers.title", icon: "providers" },
  { value: "models", label: "settings.models.title", icon: "models" },
  { value: "souls", label: "settings.souls.tab", icon: "speech-bubble" },
  { value: "files", label: "settings.files.tab", icon: "file-tree" },
  { value: "code", label: "settings.code.title", icon: "terminal" },
  { value: "keys", label: "settings.keys.tab", icon: "bullet-list" },
  { value: "reminders", label: "settings.reminders", icon: "bullet-list" },
  { value: "advanced", label: "settings.advanced.title", icon: "settings-gear" },
] as const

const SCHEME_LABELS = {
  system: "theme.scheme.system",
  light: "theme.scheme.light",
  dark: "theme.scheme.dark",
} as const

type SettingsDetail = { section?: string; action?: string }

function sectionFromDetail(detail: SettingsDetail | undefined): WorkspaceSettingsSection {
  const value = detail?.section
  if (
    value === "providers" ||
    value === "models" ||
    value === "appearance" ||
    value === "general" ||
    value === "reminders" ||
    value === "advanced"
  )
    return value
  return "general"
}

// The rail is mounted by the shell in every state, so one island owns the real
// V1 preference storage for the whole V2 window: the same settings.v3 key and
// media file, the same theme keys, and the same theme CSS application. It does
// not mount the V1 app, its router or its event stream.
type DesktopUpdates = Pick<DesktopLifecycle, "checkDesktopUpdate" | "installDesktopUpdate">

export function WorkspaceSettings(
  props: DesktopUpdates & {
    client?: OpencodeClient
    expanded: boolean
    closeRail: () => void
    onReturnToLegacy?: () => void
  },
) {
  setWorkspaceKeybinds("loading")
  onCleanup(() => setWorkspaceKeybinds(undefined))
  const [section, setSection] = createSignal<WorkspaceSettingsSection>()
  const [connectIntent, setConnectIntent] = createSignal(false)

  const open = (target: WorkspaceSettingsSection, connect = false) => {
    props.closeRail()
    setConnectIntent(connect)
    setSection(target === "advanced" && !props.onReturnToLegacy ? "general" : target)
  }

  onMount(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<SettingsDetail | undefined>).detail
      open(sectionFromDetail(detail), detail?.section === "providers" && detail?.action === "connect")
    }
    window.addEventListener("gui-v2:settings", listener)
    onCleanup(() => window.removeEventListener("gui-v2:settings", listener))
  })

  // PlatformProvider + LanguageProvider are mounted once around the whole rail
  // (workspace-rail.tsx), so the rail chrome and this island share the same V1
  // language and persistence without a second store. Only the preference and
  // theme providers stay local to the island.
  return (
    <>
      <RailSettingsFoot
        onMusic={() => {
          props.closeRail()
          window.dispatchEvent(new Event("gui-v2:toggle-music"))
        }}
        expanded={props.expanded}
        onOpen={open}
      />
      <SettingsProvider>
        <ThemeProvider defaultTheme="oc-2">
          <SettingsBridge />
          <Show when={section()}>
            {(current) => (
              <SettingsDialog
                section={current()}
                checkDesktopUpdate={props.checkDesktopUpdate}
                installDesktopUpdate={props.installDesktopUpdate}
                client={props.client}
                connectIntent={connectIntent()}
                onConnectHandled={() => setConnectIntent(false)}
                onNavigate={setSection}
                onReturnToLegacy={props.onReturnToLegacy}
                onClose={() => setSection(undefined)}
              />
            )}
          </Show>
        </ThemeProvider>
      </SettingsProvider>
    </>
  )
}

// Mirrors the real V1 stores into module signals. Everything the always-visible
// rail foot renders comes from those signals; only this bridge and the dialog
// touch the contexts.
function SettingsBridge() {
  const settings = useSettings()
  const theme = useTheme()
  setWorkspaceKeybinds(settings.keybinds)

  createEffect(() => {
    setWorkspaceProfile({
      displayName: settings.userProfile.displayName(),
      avatar: settings.userProfile.avatar(),
    })
  })

  createEffect(() => {
    // Functional update: reading the same signal inside this effect would make
    // it depend on its own write and re-run forever.
    setWorkspaceThemeState((current) => ({
      ...current,
      scheme: theme.colorScheme(),
      themeId: theme.themeId(),
    }))
  })

  createEffect(() => {
    setWorkspaceAppearanceState({
      chatBackground: settings.appearance.chatBackground(),
      homeBackground: settings.appearance.homeBackground(),
      wallpaperDim: settings.appearance.wallpaperDim(),
    })
  })

  // The resolver reads the real store inside the caller's reactive scope, so
  // transcript rows update when a soul avatar changes. A bound soul without a
  // saved image keeps its id and never borrows the global assistant avatar.
  onMount(() => {
    workspaceSettingsActions.notificationEnabled = (kind) => settings.notifications[kind]()
    workspaceSettingsActions.setScheme = (next) => theme.setColorScheme(next)
    workspaceSettingsActions.setTheme = (id) => theme.setTheme(id)
    workspaceSettingsActions.loadThemes = () => {
      if (workspaceTheme().themes.length) return
      setWorkspaceThemeState({
        ...workspaceTheme(),
        themes: theme.ids().map((id) => ({ id, name: theme.name(id) })),
      })
    }
    workspaceSettingsActions.setDisplayName = (value) => settings.userProfile.setDisplayName(value.trim())
    workspaceSettingsActions.setAvatar = (value) => settings.userProfile.setAvatar(value)
    workspaceSettingsActions.setSoulAvatar = (id, value) => {
      settings.personalization.setSoulAvatar(id, value)
      return true
    }
    workspaceSettingsActions.setChatBackground = (value) => settings.appearance.setChatBackground(value)
    workspaceSettingsActions.setHomeBackground = (value) => settings.appearance.setHomeBackground(value)
    workspaceSettingsActions.setWallpaperDim = (value) => settings.appearance.setWallpaperDim(value)
    setWorkspaceAssistantResolver((id, soul) => {
      if (!id && !soul?.id) {
        return {
          name: settings.assistantProfile.displayName() || "AI",
          src: settings.assistantProfile.avatar() || undefined,
        }
      }
      return resolveSoulAvatar(id ?? soul?.id, soul, settings.personalization.soulAvatar)
    })
  })

  onCleanup(() => {
    workspaceSettingsActions.notificationEnabled = () => false
    setWorkspaceAssistantResolver(undefined)
    workspaceSettingsActions.setScheme = () => {}
    workspaceSettingsActions.setTheme = () => {}
    workspaceSettingsActions.loadThemes = () => {}
    workspaceSettingsActions.setDisplayName = () => {}
    workspaceSettingsActions.setAvatar = () => {}
    workspaceSettingsActions.setSoulAvatar = () => false
    workspaceSettingsActions.setChatBackground = () => {}
    workspaceSettingsActions.setHomeBackground = () => {}
    workspaceSettingsActions.setWallpaperDim = () => {}
  })

  return null
}

function RailSettingsFoot(props: {
  onMusic: () => void
  expanded: boolean
  onOpen: (section: WorkspaceSettingsSection, connect?: boolean) => void
}) {
  const language = useLanguage()
  const [schemeOpen, setSchemeOpen] = createSignal(false)
  const schemeTitle = () => language.t("settings.general.row.colorScheme.title")
  return (
    <div class="gui-v2-rail-foot">
      <button
        type="button"
        class="gui-v2-rail-control"
        data-action="rail-music"
        title={musicLabels.music}
        aria-label={musicLabels.music}
        onClick={props.onMusic}
      >
        <MusicIcon name="music" />
        <span class="gui-v2-rail-label">{musicLabels.music}</span>
      </button>
      <Show
        when={props.expanded}
        fallback={
          <div class="gui-v2-rail-foot-quick">
            <button
              type="button"
              class="gui-v2-rail-control"
              data-action="rail-providers"
              aria-label={language.t("settings.providers.title")}
              title={language.t("settings.providers.title")}
              onClick={() => props.onOpen("providers")}
            >
              <Icon name="providers" />
            </button>
            <div class="gui-v2-rail-scheme-anchor">
              <button
                type="button"
                class="gui-v2-rail-control"
                data-action="rail-scheme"
                aria-label={schemeTitle()}
                title={schemeTitle()}
                aria-expanded={schemeOpen()}
                onClick={() => setSchemeOpen((open) => !open)}
              >
                <Icon name="photo" />
              </button>
              <Show when={schemeOpen()}>
                <div class="gui-v2-rail-scheme-popover" role="dialog" aria-label={schemeTitle()}>
                  <SchemeStrip vertical onPick={() => setSchemeOpen(false)} />
                </div>
              </Show>
            </div>
          </div>
        }
      >
        <button
          type="button"
          class="gui-v2-rail-control"
          data-action="rail-providers"
          aria-label={language.t("settings.providers.title")}
          title={language.t("settings.providers.title")}
          onClick={() => props.onOpen("providers")}
        >
          <Icon name="providers" />
          <span class="gui-v2-rail-label">{language.t("settings.providers.title")}</span>
        </button>
        <SchemeStrip />
      </Show>
      <button
        type="button"
        class="gui-v2-rail-control gui-v2-rail-settings"
        data-action="open-settings"
        aria-label={language.t("settings.title")}
        title={language.t("settings.title")}
        onClick={() => props.onOpen("general")}
      >
        <Icon name="settings-gear" />
        <span class="gui-v2-rail-label">{language.t("settings.title")}</span>
      </button>
    </div>
  )
}

function SchemeStrip(props: { vertical?: boolean; onPick?: () => void }) {
  const language = useLanguage()
  return (
    <div
      class="gui-v2-scheme-strip"
      data-orientation={props.vertical ? "vertical" : "horizontal"}
      role="group"
      aria-label={language.t("settings.general.row.colorScheme.title")}
    >
      <For each={SIDEBAR_SCHEMES}>
        {(item) => (
          <button
            type="button"
            data-value={item}
            aria-pressed={workspaceTheme().scheme === item}
            title={language.t(SCHEME_LABELS[item])}
            onClick={() => {
              workspaceSettingsActions.setScheme(item)
              props.onPick?.()
            }}
          >
            <i class="gui-v2-scheme-swatch" data-value={item} aria-hidden="true" />
            <span>{language.t(SCHEME_LABELS[item])}</span>
          </button>
        )}
      </For>
    </div>
  )
}

function SettingsDialog(
  props: DesktopUpdates & {
    section: WorkspaceSettingsSection
    client?: OpencodeClient
    connectIntent: boolean
    onConnectHandled: () => void
    onNavigate: (section: WorkspaceSettingsSection) => void
    onReturnToLegacy?: () => void
    onClose: () => void
  },
) {
  const language = useLanguage()
  let dialog!: HTMLDialogElement
  let pressedBackdrop = false
  onMount(() => {
    if (!dialog.open) dialog.showModal()
  })
  return (
    <dialog
      ref={dialog}
      class="gui-v2-settings"
      aria-labelledby="gui-v2-settings-title"
      onClose={() => props.onClose()}
      onPointerDown={(event) => {
        pressedBackdrop = event.target === event.currentTarget
      }}
      onClick={(event) => {
        if (pressedBackdrop && event.target === event.currentTarget) dialog.close()
        pressedBackdrop = false
      }}
    >
      <header class="gui-v2-settings-head">
        <h2 id="gui-v2-settings-title">{language.t("settings.title")}</h2>
        <button
          type="button"
          class="gui-v2-settings-icon-button"
          aria-label={language.t("common.close")}
          title={language.t("common.close")}
          onClick={() => dialog.close()}
        >
          <Icon name="close" />
        </button>
      </header>
      <div class="gui-v2-settings-layout">
        <nav class="gui-v2-settings-nav" aria-label={language.t("settings.title")}>
          <For each={SETTINGS_SECTIONS.filter((item) => item.value !== "advanced" || props.onReturnToLegacy)}>
            {(item) => (
              <button
                type="button"
                data-section={item.value}
                aria-current={props.section === item.value ? "page" : undefined}
                onClick={() => props.onNavigate(item.value)}
              >
                <Icon name={item.icon} />
                <span>{t(item.label)}</span>
              </button>
            )}
          </For>
        </nav>
        <section class="gui-v2-settings-content">
          <Switch>
            <Match when={props.section === "reminders"}>
              <Show when={props.client?.global?.reminder} keyed fallback={<p role="status">{t("loading")}</p>}>
                {(api) => <ReminderSettingsPanel api={api} />}
              </Show>
            </Match>
            <Match when={props.section === "general"}>
              <GeneralSection desktop={!!props.checkDesktopUpdate} />
              <Show when={props.checkDesktopUpdate}>
                <DesktopUpdateSettings
                  checkDesktopUpdate={props.checkDesktopUpdate}
                  installDesktopUpdate={props.installDesktopUpdate}
                />
              </Show>
            </Match>
            <Match when={props.section === "appearance"}>
              <AppearanceSection />
            </Match>
            <Match when={props.section === "providers"}>
              <ProvidersSection
                client={props.client}
                connectIntent={props.connectIntent}
                onConnectHandled={props.onConnectHandled}
              />
            </Match>
            <Match when={props.section === "souls"}>
              <SettingsSouls client={props.client!} />
            </Match>
            <Match when={props.section === "files"}>
              <Show when={props.client} keyed fallback={<p role="status">{t("loading")}</p>}>
                {(client) => <SettingsFiles client={client} />}
              </Show>
            </Match>
            <Match when={props.section === "keys"}>
              <SettingsKeys client={props.client} />
            </Match>
            <Match when={props.section === "code"}>
              <Show when={props.client} keyed fallback={<p role="status">{t("loading")}</p>}>
                {(client) => <SettingsCode client={client} />}
              </Show>
            </Match>
            <Match when={props.section === "models"}>
              <ModelsSection client={props.client} />
            </Match>
            <Match when={props.section === "advanced" && props.onReturnToLegacy}>
              <SettingsPanel title={t("settings.advanced.title")} slot="settings-advanced">
                <SettingsGroup>
                  <SettingsRow label={t("settings.advanced.interface")} hint={t("settings.advanced.interfaceDescription")}>
                    <SettingsButton
                      action="return-v1"
                      onClick={() => {
                        dialog.close()
                        props.onReturnToLegacy?.()
                      }}
                    >
                      {t("return")}
                    </SettingsButton>
                  </SettingsRow>
                </SettingsGroup>
              </SettingsPanel>
            </Match>
          </Switch>
        </section>
      </div>
    </dialog>
  )
}

function DesktopUpdateSettings(props: DesktopUpdates) {
  const [busy, setBusy] = createSignal(false)
  const [result, setResult] = createSignal<DesktopUpdate>()
  const [installFailed, setInstallFailed] = createSignal(false)
  async function check() {
    if (busy() || !props.checkDesktopUpdate) return
    setBusy(true)
    setInstallFailed(false)
    try {
      setResult(await props.checkDesktopUpdate())
    } catch {
      setResult({ available: false, status: "failed" })
    } finally {
      setBusy(false)
    }
  }
  async function install() {
    if (busy() || !result()?.available || !props.installDesktopUpdate) return
    setBusy(true)
    try {
      setInstallFailed(!(await props.installDesktopUpdate()))
    } catch {
      setInstallFailed(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <SettingsPanel title={t("desktop.update.title")} slot="desktop-updates">
      <SettingsGroup>
        <SettingsRow label={t("desktop.update.check")}>
          <SettingsButton action="check-desktop-update" disabled={busy()} onClick={() => void check()}>
            {t("desktop.update.check")}
          </SettingsButton>
          <Show when={result()?.available && props.installDesktopUpdate}>
            <SettingsButton action="install-desktop-update" disabled={busy()} onClick={() => void install()}>
              {t("desktop.update.install")}
            </SettingsButton>
          </Show>
        </SettingsRow>
      </SettingsGroup>
      <Show when={result()}>
        {(checked) => (
          <p class="gui-v2-settings-note" role="status">
            {t(`desktop.update.${checked().status}`)} {checked().version}
          </p>
        )}
      </Show>
      <Show when={installFailed()}>
        <p class="gui-v2-settings-note" data-tone="warn" role="alert">
          {t("desktop.update.installFailed")}
        </p>
      </Show>
    </SettingsPanel>
  )
}

function GeneralSection(props: { desktop: boolean }) {
  const language = useLanguage()
  const { notifications } = useSettings()
  const [error, setError] = createSignal<string>()
  let fileInput: HTMLInputElement | undefined
  const readAvatar = (file: File | undefined) => {
    if (!file) return
    if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(file.type)) {
      setError(language.t("common.requestFailed"))
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === "string") {
        workspaceSettingsActions.setAvatar(reader.result)
        setError(undefined)
      }
    }
    reader.onerror = () => setError(language.t("common.requestFailed"))
    reader.readAsDataURL(file)
  }
  const name = () => workspaceProfile.displayName()
  return (
    <SettingsPanel title={language.t("settings.tab.general")} slot="settings-general">
      <SettingsGroup>
        <SettingsRow
          label={language.t("settings.general.row.displayName.title")}
          hint={language.t("settings.general.row.displayName.description")}
        >
          <input
            class="gui-v2-settings-input"
            type="text"
            aria-label={language.t("settings.general.row.displayName.title")}
            maxlength="32"
            value={name()}
            placeholder={language.t("settings.general.row.displayName.placeholder")}
            spellcheck={false}
            onInput={(event) => workspaceSettingsActions.setDisplayName(event.currentTarget.value)}
          />
        </SettingsRow>
        <SettingsRow
          label={language.t("settings.general.row.avatar.title")}
          hint={language.t("settings.general.row.avatar.description")}
        >
          <div class="gui-v2-settings-avatar-row">
            <span class="gui-v2-settings-avatar" aria-hidden="true">
              <Show when={workspaceProfile.avatar()} fallback={name().slice(0, 1) || "U"}>
                {(src) => <img src={src()} alt="" />}
              </Show>
            </span>
            <button type="button" class="gui-v2-settings-button" onClick={() => fileInput?.click()}>
              {language.t("settings.general.action.upload")}
            </button>
            <Show when={workspaceProfile.avatar()}>
              <button type="button" class="gui-v2-settings-link" onClick={() => workspaceSettingsActions.setAvatar("")}>
                {language.t("settings.general.action.remove")}
              </button>
            </Show>
            <input
              ref={fileInput}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              hidden
              aria-label={language.t("settings.general.action.upload")}
              onChange={(event) => {
                readAvatar(event.currentTarget.files?.[0])
                event.currentTarget.value = ""
              }}
            />
          </div>
        </SettingsRow>
      </SettingsGroup>
      <Show when={error()}>
        {(message) => (
          <p class="gui-v2-settings-note" data-tone="warn" role="alert">
            {message()}
          </p>
        )}
      </Show>
      <Show when={props.desktop}>
        <SettingsGroup>
          <SettingsRow label={t("desktop.notify.general")}>
            <input
              type="checkbox"
              aria-label={t("desktop.notify.general")}
              checked={notifications.agent()}
              onChange={(e) => notifications.setAgent(e.currentTarget.checked)}
            />
          </SettingsRow>
          <SettingsRow label={t("desktop.notify.approval")}>
            <input
              type="checkbox"
              aria-label={t("desktop.notify.approval")}
              checked={notifications.permissions()}
              onChange={(e) => notifications.setPermissions(e.currentTarget.checked)}
            />
          </SettingsRow>
          <SettingsRow label={t("desktop.notify.error")}>
            <input
              type="checkbox"
              aria-label={t("desktop.notify.error")}
              checked={notifications.errors()}
              onChange={(e) => notifications.setErrors(e.currentTarget.checked)}
            />
          </SettingsRow>
        </SettingsGroup>
      </Show>
    </SettingsPanel>
  )
}

function AppearanceSection() {
  const language = useLanguage()
  onMount(() => workspaceSettingsActions.loadThemes())
  return (
    <SettingsPanel title={language.t("settings.general.section.appearance")} slot="settings-appearance">
      <SettingsGroup>
        <SettingsRow label={language.t("settings.general.row.colorScheme.title")}>
          <SchemeStrip />
        </SettingsRow>
        <SettingsRow
          label={language.t("settings.general.row.theme.title")}
          hint={language.t("settings.general.row.theme.description")}
        >
          <SettingsSelect
            label={language.t("settings.general.row.theme.title")}
            value={workspaceTheme().themeId}
            options={workspaceTheme().themes.map((theme) => ({ value: theme.id, label: theme.name }))}
            onChange={workspaceSettingsActions.setTheme}
          />
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup>
        <ImageRow
          label={language.t("settings.general.row.chatBackground.title")}
          value={workspaceAppearance().chatBackground}
          onPick={(value) => workspaceSettingsActions.setChatBackground(value)}
          onRemove={() => workspaceSettingsActions.setChatBackground("")}
        />
        <ImageRow
          label={language.t("settings.general.row.homeBackground.title")}
          value={workspaceAppearance().homeBackground}
          onPick={(value) => workspaceSettingsActions.setHomeBackground(value)}
          onRemove={() => workspaceSettingsActions.setHomeBackground("")}
        />
        <SettingsRow
          label={language.t("settings.general.row.wallpaperDim.title")}
          hint={language.t("settings.general.row.wallpaperDim.description")}
        >
          <span class="gui-v2-settings-range">
            <input
              type="range"
              aria-label={language.t("settings.general.row.wallpaperDim.title")}
              min="0"
              max="60"
              step="2"
              value={workspaceAppearance().wallpaperDim}
              onInput={(event) => workspaceSettingsActions.setWallpaperDim(Number(event.currentTarget.value))}
            />
            <output>{workspaceAppearance().wallpaperDim}%</output>
          </span>
        </SettingsRow>
      </SettingsGroup>
    </SettingsPanel>
  )
}

function ImageRow(props: { label: string; value: string; onPick: (value: string) => void; onRemove: () => void }) {
  const language = useLanguage()
  const [error, setError] = createSignal<string>()
  let fileInput: HTMLInputElement | undefined
  const pick = (file: File | undefined) => {
    if (!file) return
    if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(file.type)) {
      setError(language.t("common.requestFailed"))
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === "string") {
        props.onPick(reader.result)
        setError(undefined)
      }
    }
    reader.onerror = () => setError(language.t("common.requestFailed"))
    reader.readAsDataURL(file)
  }
  return (
    <SettingsRow label={props.label}>
      <div class="gui-v2-settings-avatar-row">
        <Show when={props.value}>{(src) => <img class="gui-v2-settings-wall-thumb" src={src()} alt="" />}</Show>
        <button type="button" class="gui-v2-settings-button" onClick={() => fileInput?.click()}>
          {language.t("settings.general.action.upload")}
        </button>
        <Show when={props.value}>
          <button type="button" class="gui-v2-settings-link" onClick={() => props.onRemove()}>
            {language.t("settings.general.action.remove")}
          </button>
        </Show>
        <input
          ref={fileInput}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          hidden
          aria-label={language.t("settings.general.action.upload")}
          onChange={(event) => {
            pick(event.currentTarget.files?.[0])
            event.currentTarget.value = ""
          }}
        />
        <Show when={error()}>
          {(message) => (
            <small class="gui-v2-settings-note" data-tone="warn" role="alert">
              {message()}
            </small>
          )}
        </Show>
      </div>
    </SettingsRow>
  )
}
