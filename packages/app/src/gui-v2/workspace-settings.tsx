import { ReminderSettingsPanel } from "@/components/settings-reminders"
import type { DesktopLifecycle, DesktopUpdate } from "./desktop-lifecycle"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { ThemeProvider, useTheme } from "@redcode-ai/ui/theme/context"
import { useLanguage } from "@/context/language"
import { SettingsProvider, useSettings } from "@/context/settings"
import { resolveSoulAvatar } from "@/utils/soul-avatar"
import { playSoundById, SOUND_OPTIONS } from "@/utils/sound"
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
import { createReleaseHighlights, ReleaseHighlightsDialog } from "./release-highlights"
import { SettingsServers, type SettingsServersProps } from "./workspace-settings-servers"
import "./workspace-settings.css"

export type WorkspaceSettingsSection =
  | "general"
  | "appearance"
  | "providers"
  | "models"
  | "code"
  | "keys"
  | "souls"
  | "files"
  | "reminders"
  | "servers"

const SETTINGS_SECTIONS = [
  { value: "general", label: "settings.tab.general", icon: "settings-gear" },
  { value: "appearance", label: "settings.appearance.title", icon: "photo" },
  { value: "providers", label: "settings.providers.title", icon: "providers" },
  { value: "models", label: "settings.models.title", icon: "models" },
  { value: "souls", label: "settings.souls.tab", icon: "speech-bubble" },
  { value: "files", label: "settings.files.tab", icon: "file-tree" },
  { value: "code", label: "settings.code.title", icon: "terminal" },
  { value: "servers", label: "settings.servers.tab", icon: "dot-grid" },
  { value: "keys", label: "settings.keys.tab", icon: "bullet-list" },
  { value: "reminders", label: "settings.reminders", icon: "bullet-list" },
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
    value === "servers" ||
    value === "reminders"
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
    // MCP 的即时连接作用于某个目录的运行实例；不传时走服务端默认实例。
    directory?: string
    // 应用版本：版本变化且开关开启时展示「新功能」。
    appVersion?: string
    // 服务器切换：列表、真实切换与健康检查由宿主提供；不传时该页只显示说明。
    servers?: SettingsServersProps
    expanded: boolean
    closeRail: () => void
  },
) {
  setWorkspaceKeybinds("loading")
  onCleanup(() => setWorkspaceKeybinds(undefined))
  const [section, setSection] = createSignal<WorkspaceSettingsSection>()
  const [connectIntent, setConnectIntent] = createSignal(false)

  const open = (target: WorkspaceSettingsSection, connect = false) => {
    props.closeRail()
    setConnectIntent(connect)
    setSection(target)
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
          <ReleaseHighlights version={props.appVersion} />
          <Show when={section()}>
            {(current) => (
              <SettingsDialog
                section={current()}
                checkDesktopUpdate={props.checkDesktopUpdate}
                installDesktopUpdate={props.installDesktopUpdate}
                client={props.client}
                directory={props.directory}
                servers={props.servers}
                connectIntent={connectIntent()}
                onConnectHandled={() => setConnectIntent(false)}
                onNavigate={setSection}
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
// 应用版本变化且「新功能」开关开启时弹一次；读写的是 V1 同一份 highlights.v1，
// 用户在 V1 看过的版本到 V2 不会再弹。
function ReleaseHighlights(props: { version?: string }) {
  const settings = useSettings()
  const [controller, setController] = createSignal<ReturnType<typeof createReleaseHighlights>>()
  createEffect(() => {
    if (!props.version || !settings.ready()) return
    const instance = createReleaseHighlights({
      version: props.version,
      enabled: () => settings.general.releaseNotes(),
    })
    setController(() => instance)
    onCleanup(() => {
      instance.dispose()
      setController(undefined)
    })
  })
  return (
    <Show when={controller()}>
      {(instance) => (
        <Show when={instance().state() === "ready"}>
          <ReleaseHighlightsDialog
            notes={instance().notes()}
            onDismiss={() => instance().dismiss()}
            onDisable={() => {
              settings.general.setReleaseNotes(false)
              instance().disable()
            }}
          />
        </Show>
      )}
    </Show>
  )
}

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
      fontSize: settings.appearance.fontSize(),
      terminalFont: settings.appearance.terminalFont(),
    })
  })

  // The V1 settings store already publishes --font-family-sans/mono on the root,
  // but its --font-size-* variables are not the px sizes used by the V2 sheets.
  // Expose the scale once here so the gui-v2 CSS can size text relative to the
  // same 14px baseline without duplicating the per-step table.
  createEffect(() => {
    if (typeof document === "undefined") return
    document.documentElement.style.setProperty("--gui-v2-font-scale", String(settings.appearance.fontSize() / 14))
  })

  // The resolver reads the real store inside the caller's reactive scope, so
  // transcript rows update when a soul avatar changes. A bound soul without a
  // saved image keeps its id and never borrows the global assistant avatar.
  onMount(() => {
    workspaceSettingsActions.notificationEnabled = (kind) => settings.notifications[kind]()
    workspaceSettingsActions.soundFor = (kind) => {
      switch (kind) {
        case "agent":
          return settings.sounds.agentEnabled() ? settings.sounds.agent() : undefined
        case "permissions":
          return settings.sounds.permissionsEnabled() ? settings.sounds.permissions() : undefined
        case "errors":
          return settings.sounds.errorsEnabled() ? settings.sounds.errors() : undefined
      }
    }
    workspaceSettingsActions.playSound = (id) => {
      void playSoundById(id)
    }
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
    workspaceSettingsActions.soulAvatar = (id) => settings.personalization.soulAvatar(id)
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
    workspaceSettingsActions.soundFor = () => undefined
    workspaceSettingsActions.playSound = () => {}
    setWorkspaceAssistantResolver(undefined)
    workspaceSettingsActions.setScheme = () => {}
    workspaceSettingsActions.setTheme = () => {}
    workspaceSettingsActions.loadThemes = () => {}
    workspaceSettingsActions.setDisplayName = () => {}
    workspaceSettingsActions.setAvatar = () => {}
    workspaceSettingsActions.setSoulAvatar = () => false
    workspaceSettingsActions.soulAvatar = () => ""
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
    directory?: string
    servers?: SettingsServersProps
    connectIntent: boolean
    onConnectHandled: () => void
    onNavigate: (section: WorkspaceSettingsSection) => void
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
          <For each={SETTINGS_SECTIONS.filter((item) => item.value !== "servers" || !!props.servers)}>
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
            <Match when={props.section === "servers"}>
              <Show when={props.servers} keyed fallback={<p role="status">{t("loading")}</p>}>
                {(servers) => <SettingsServers {...servers} />}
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
                {(client) => <SettingsCode client={client} directory={props.directory} />}
              </Show>
            </Match>
            <Match when={props.section === "models"}>
              <ModelsSection client={props.client} />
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
    <div class="gui-v2-settings-section" data-slot="desktop-updates">
      <h3>{t("desktop.update.title")}</h3>
      <button class="gui-v2-settings-button" type="button" disabled={busy()} onClick={() => void check()}>
        {t("desktop.update.check")}
      </button>
      <Show when={result()}>
        {(checked) => (
          <p role="status">
            {t(`desktop.update.${checked().status}`)} {checked().version}
          </p>
        )}
      </Show>
      <Show when={result()?.available && props.installDesktopUpdate}>
        <button class="gui-v2-settings-button" type="button" disabled={busy()} onClick={() => void install()}>
          {t("desktop.update.install")}
        </button>
      </Show>
      <Show when={installFailed()}>
        <p role="alert">{t("desktop.update.installFailed")}</p>
      </Show>
    </div>
  )
}

function GeneralSection(props: { desktop: boolean }) {
  const language = useLanguage()
  const settings = useSettings()
  const { notifications } = settings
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
    <div class="gui-v2-settings-section">
      <h3>{language.t("settings.tab.general")}</h3>
      <Show when={props.desktop}>
        <div class="gui-v2-settings-row">
          <label>
            <input
              type="checkbox"
              checked={notifications.agent()}
              onChange={(e) => notifications.setAgent(e.currentTarget.checked)}
            />{" "}
            {t("desktop.notify.general")}
          </label>
          <label>
            <input
              type="checkbox"
              checked={notifications.permissions()}
              onChange={(e) => notifications.setPermissions(e.currentTarget.checked)}
            />{" "}
            {t("desktop.notify.approval")}
          </label>
          <label>
            <input
              type="checkbox"
              checked={notifications.errors()}
              onChange={(e) => notifications.setErrors(e.currentTarget.checked)}
            />{" "}
            {t("desktop.notify.error")}
          </label>
        </div>
      </Show>
      <label class="gui-v2-settings-field">
        <span>{language.t("settings.general.row.displayName.title")}</span>
        <input
          type="text"
          maxlength="32"
          value={name()}
          placeholder={language.t("settings.general.row.displayName.placeholder")}
          spellcheck={false}
          onInput={(event) => workspaceSettingsActions.setDisplayName(event.currentTarget.value)}
        />
        <small>{language.t("settings.general.row.displayName.description")}</small>
      </label>
      <div class="gui-v2-settings-row">
        <span>{language.t("settings.general.row.avatar.title")}</span>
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
      </div>
      <Show when={error()}>
        {(message) => (
          <p class="gui-v2-settings-note" data-tone="warn" role="alert">
            {message()}
          </p>
        )}
      </Show>
      <p class="gui-v2-settings-hint">{language.t("settings.general.row.avatar.description")}</p>
      <label class="gui-v2-settings-row">
        <span>{language.t("settings.general.row.releaseNotes.title")}</span>
        <input
          type="checkbox"
          data-action="settings-release-notes"
          checked={settings.general.releaseNotes()}
          onChange={(event) => settings.general.setReleaseNotes(event.currentTarget.checked)}
        />
        <small>{language.t("settings.general.row.releaseNotes.description")}</small>
      </label>
      <SoundsSection />
    </div>
  )
}

const FONT_SIZES = [12, 13, 14, 15, 16, 17, 18, 20] as const

function AppearanceSection() {
  const language = useLanguage()
  const { appearance } = useSettings()
  onMount(() => workspaceSettingsActions.loadThemes())
  return (
    <div class="gui-v2-settings-section">
      <h3>{language.t("settings.general.section.appearance")}</h3>
      <div class="gui-v2-settings-row">
        <span>{language.t("settings.general.row.colorScheme.title")}</span>
        <SchemeStrip />
      </div>
      <label class="gui-v2-settings-field">
        <span>{language.t("settings.general.row.theme.title")}</span>
        <select
          value={workspaceTheme().themeId}
          onChange={(event) => workspaceSettingsActions.setTheme(event.currentTarget.value)}
        >
          <For each={workspaceTheme().themes}>{(theme) => <option value={theme.id}>{theme.name}</option>}</For>
        </select>
        <small>{language.t("settings.general.row.theme.description")}</small>
      </label>
      {/* The V2 platform bridge exposes no font enumeration, so these rows take a
          manual family name and treat an empty value as "system default" — the
          same "" sentinel V1's setters persist. */}
      <FontField
        action="settings-ui-font"
        title={language.t("settings.general.row.uiFont.title")}
        description={language.t("settings.general.row.uiFont.description")}
        value={appearance.uiFont()}
        onInput={(value) => appearance.setUIFont(value)}
      />
      <FontField
        action="settings-code-font"
        title={language.t("settings.general.row.font.title")}
        description={language.t("settings.general.row.font.description")}
        value={appearance.font()}
        onInput={(value) => appearance.setFont(value)}
      />
      <FontField
        action="settings-terminal-font"
        title={language.t("settings.general.row.terminalFont.title")}
        description={language.t("settings.general.row.terminalFont.description")}
        value={appearance.terminalFont()}
        onInput={(value) => appearance.setTerminalFont(value)}
      />
      <label class="gui-v2-settings-field">
        <span>{language.t("settings.general.row.fontSize.title")}</span>
        <select
          class="gui-v2-settings-select"
          data-action="settings-font-size"
          value={String(appearance.fontSize())}
          onChange={(event) => appearance.setFontSize(Number(event.currentTarget.value))}
        >
          <For each={FONT_SIZES}>{(size) => <option value={String(size)}>{`${size}px`}</option>}</For>
        </select>
        <small>{language.t("settings.general.row.fontSize.description")}</small>
      </label>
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
      <label class="gui-v2-settings-field">
        <span>{language.t("settings.general.row.wallpaperDim.title")}</span>
        <span class="gui-v2-settings-range">
          <input
            type="range"
            min="0"
            max="60"
            step="2"
            value={workspaceAppearance().wallpaperDim}
            onInput={(event) => workspaceSettingsActions.setWallpaperDim(Number(event.currentTarget.value))}
          />
          <output>{workspaceAppearance().wallpaperDim}%</output>
        </span>
        <small>{language.t("settings.general.row.wallpaperDim.description")}</small>
      </label>
    </div>
  )
}

function FontField(props: {
  action: string
  title: string
  description: string
  value: string
  onInput: (value: string) => void
}) {
  const language = useLanguage()
  const fallback = () => language.t("settings.general.row.font.undefined")
  return (
    <div class="gui-v2-settings-field">
      <span>{props.title}</span>
      <div class="gui-v2-settings-font">
        <input
          type="text"
          spellcheck={false}
          autocomplete="off"
          data-action={props.action}
          aria-label={props.title}
          placeholder={fallback()}
          value={props.value}
          onInput={(event) => props.onInput(event.currentTarget.value)}
        />
        <button
          type="button"
          class="gui-v2-settings-button"
          data-action={`${props.action}-default`}
          aria-label={`${language.t("common.default")}: ${props.title}`}
          onClick={() => props.onInput("")}
        >
          {language.t("common.default")}
        </button>
      </div>
      <small>{props.description}</small>
    </div>
  )
}

function SoundsSection() {
  const language = useLanguage()
  const { sounds } = useSettings()
  const preview = (id: string) => workspaceSettingsActions.playSound(id)
  return (
    <div class="gui-v2-settings-sounds">
      <h3>{language.t("settings.general.section.sounds")}</h3>
      <SoundField
        action="settings-sounds-agent"
        title={language.t("settings.general.sounds.agent.title")}
        description={language.t("settings.general.sounds.agent.description")}
        enabled={sounds.agentEnabled()}
        id={sounds.agent()}
        onPick={(id) => {
          sounds.setAgentEnabled(true)
          sounds.setAgent(id)
          preview(id)
        }}
        onNone={() => sounds.setAgentEnabled(false)}
      />
      <SoundField
        action="settings-sounds-permissions"
        title={language.t("settings.general.sounds.permissions.title")}
        description={language.t("settings.general.sounds.permissions.description")}
        enabled={sounds.permissionsEnabled()}
        id={sounds.permissions()}
        onPick={(id) => {
          sounds.setPermissionsEnabled(true)
          sounds.setPermissions(id)
          preview(id)
        }}
        onNone={() => sounds.setPermissionsEnabled(false)}
      />
      <SoundField
        action="settings-sounds-errors"
        title={language.t("settings.general.sounds.errors.title")}
        description={language.t("settings.general.sounds.errors.description")}
        enabled={sounds.errorsEnabled()}
        id={sounds.errors()}
        onPick={(id) => {
          sounds.setErrorsEnabled(true)
          sounds.setErrors(id)
          preview(id)
        }}
        onNone={() => sounds.setErrorsEnabled(false)}
      />
    </div>
  )
}

function SoundField(props: {
  action: string
  title: string
  description: string
  enabled: boolean
  id: string
  onPick: (id: string) => void
  onNone: () => void
}) {
  const language = useLanguage()
  // A stored id from an older build may no longer exist; show "none" instead of
  // a blank select so the row still reflects a valid state.
  const current = () => (props.enabled && SOUND_OPTIONS.some((option) => option.id === props.id) ? props.id : "none")
  return (
    <label class="gui-v2-settings-field">
      <span>{props.title}</span>
      <select
        class="gui-v2-settings-select"
        data-action={props.action}
        value={current()}
        onChange={(event) => {
          const id = event.currentTarget.value
          if (id === "none") return props.onNone()
          props.onPick(id)
        }}
      >
        <option value="none">{language.t("sound.option.none")}</option>
        <For each={SOUND_OPTIONS}>{(option) => <option value={option.id}>{language.t(option.label)}</option>}</For>
      </select>
      <small>{props.description}</small>
    </label>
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
    <div class="gui-v2-settings-row">
      <span>{props.label}</span>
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
    </div>
  )
}
