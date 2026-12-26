import { isImeKey } from "@redcode-ai/ui/hooks"
import type { DesktopLifecycle, DesktopUpdate } from "./desktop-lifecycle"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { ThemeProvider, useTheme } from "@redcode-ai/ui/theme/context"
import { useLanguage } from "@/context/language"
import { SettingsProvider, useSettings } from "@/context/settings"
import { BabyBook } from "@/pet/baby-book"
import { PetLayer } from "@/pet/pet-layer"
import { claimChatAvatar, resolveSoulAvatar } from "@/utils/soul-avatar"
import { playSoundById, SOUND_OPTIONS } from "@/utils/sound"
import { createEffect, createMemo, createSignal, For, lazy, Match, onCleanup, onMount, Show, Suspense, Switch, useContext } from "solid-js"
import { WorkspacePetContext } from "./workspace-pet"
import {
  setWorkspaceAppearanceState,
  setWorkspaceLastSoul,
  workspaceAppearance,
  workspaceSettingsActions,
} from "./workspace-settings-state"
import { setWorkspaceAssistantResolver, setWorkspaceProfile, workspaceProfile } from "./workspace-settings-profile"
import { ModelsSection, ProvidersSection } from "./workspace-settings-providers"
import { t } from "./strings"
import { createV2Tooltip } from "./v2-tooltip"
import { SettingsCode } from "./workspace-settings-code"
import { SettingsComposer } from "./workspace-settings-composer"
import { settingsCodeT } from "./workspace-settings-code.strings"
import { SettingsService } from "./workspace-settings-service"
import { settingsServiceT } from "./workspace-settings-service.strings"
import { SettingsKeys } from "./workspace-settings-keys"
import { SettingsCodePartners, SettingsSouls } from "./workspace-settings-souls"
import { SettingsFiles } from "./workspace-settings-files"
import { setWorkspaceKeybinds, workspaceShortcuts } from "./workspace-shortcuts"
import { findSettings, type SettingSearchEntry } from "./workspace-settings-search"
import { WorkspaceThemeGallery } from "./workspace-theme-gallery"
import { SettingsButton, SettingsGroup, SettingsPanel, SettingsRow, SettingsSwitch } from "./workspace-settings-ui"
import { createReleaseHighlights, ReleaseHighlightsDialog } from "./release-highlights"
import { SettingsServers, type SettingsServersProps } from "./workspace-settings-servers"
import type { MobileGatewayBridge } from "@/context/platform"
import { SettingsMobileGateway } from "./workspace-settings-mobile"
import "./workspace-settings.css"
import "./workspace-settings-catalog.css"

const ReminderSettingsPanel = lazy(() =>
  import("@/components/settings-reminders").then(({ ReminderSettingsPanel: panel }) => ({ default: panel })),
)

export type WorkspaceSettingsSection =
  | "general"
  | "appearance"
  | "providers"
  | "models"
  | "code"
  | "keys"
  | "souls"
  | "partners"
  | "files"
  | "reminders"
  | "servers"
  | "mobileGateway"
  | "service"

const SETTINGS_GROUPS = [
  {
    title: "settings.group.account",
    items: [
      { value: "general", label: "settings.tab.general", icon: "sliders" },
      { value: "souls", label: "settings.souls.tab", icon: "speech-bubble" },
      { value: "partners", label: "settings.partners.tab", icon: "code-lines" },
      { value: "files", label: "settings.files.tab", icon: "file-tree" },
    ],
  },
  {
    title: "settings.appearance.title",
    items: [{ value: "appearance", label: "settings.appearance.title", icon: "photo" }],
  },
  {
    title: "settings.group.models",
    items: [
      { value: "providers", label: "settings.providers.title", icon: "providers" },
      { value: "models", label: "settings.models.title", icon: "models" },
    ],
  },
  {
    title: "settings.advanced.title",
    items: [
      { value: "code", label: "settings.code.title", icon: "terminal" },
      { value: "service", label: "settings.service.title", icon: "server" },
      { value: "servers", label: "settings.servers.tab", icon: "dot-grid" },
      { value: "mobileGateway", label: "settings.mobileGateway.title", icon: "dot-grid" },
      { value: "keys", label: "settings.keys.tab", icon: "bullet-list" },
      { value: "reminders", label: "settings.reminders", icon: "bell" },
    ],
  },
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
    value === "mobileGateway" ||
    value === "service" ||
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
    serverKey?: string
    // MCP 的即时连接作用于某个目录的运行实例；不传时走服务端默认实例。
    directory?: string
    // 应用版本：版本变化且开关开启时展示「新功能」。
    appVersion?: string
    // 服务器切换：列表、真实切换与健康检查由宿主提供；不传时该页只显示说明。
    servers?: SettingsServersProps
    localCode?: boolean
    sessionID?: string
    mobileGateway?: MobileGatewayBridge
    closeRail: () => void
    // 侧栏当前是否展开；收起时设置入口只剩图标，需要气泡补名称。
    railExpanded?: boolean
  },
) {
  setWorkspaceKeybinds("loading")
  const pet = useContext(WorkspacePetContext)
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
      <RailSettingsFoot onOpen={() => open("general")} railExpanded={props.railExpanded} />
      <SettingsProvider>
        <ThemeProvider defaultTheme="oc-2">
          <SettingsBridge />
          {pet && (
            <PetLayer
              bridge={pet.bridge}
              baby={pet.baby?.display()}
              events={pet.events()}
              sessionID={pet.sessionID()}
              directory={props.directory}
              snapshot={pet.snapshot(props.directory)}
            />
          )}
          <ReleaseHighlights version={props.appVersion} />
          <Show when={section()}>
            {(current) => (
              <SettingsDialog
                section={current()}
                checkDesktopUpdate={props.checkDesktopUpdate}
                installDesktopUpdate={props.installDesktopUpdate}
                client={props.client}
                serverKey={props.serverKey}
                directory={props.directory}
                servers={props.servers}
                localCode={props.localCode}
                sessionID={props.sessionID}
                mobileGateway={props.mobileGateway}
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
  setWorkspaceKeybinds(settings.keybinds)
  createEffect(() => {
    const read = settings.ready() ? settings.personalization.lastSoul : undefined
    setWorkspaceLastSoul(() => read)
  })

  createEffect(() => {
    setWorkspaceProfile({
      displayName: settings.userProfile.displayName(),
      avatar: settings.userProfile.avatar(),
    })
  })

  createEffect(() => {
    setWorkspaceAppearanceState({
      chatBackground: settings.appearance.chatBackground(),
      homeBackground: settings.appearance.homeBackground(),
      wallpaperDim: settings.appearance.wallpaperDim(),
      readerContrast: settings.appearance.readerContrast(),
      detailedUsage: settings.appearance.detailedUsage(),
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
    workspaceSettingsActions.setDisplayName = (value) => settings.userProfile.setDisplayName(value.trim())
    workspaceSettingsActions.setAvatar = (value) => settings.userProfile.setAvatar(value)
    workspaceSettingsActions.setSoulAvatar = (id, value) => {
      settings.personalization.setSoulAvatar(id, value)
      return true
    }
    workspaceSettingsActions.soulAvatar = (id) => settings.personalization.soulAvatar(id)
    // 等设置与媒体都完成水合再建键，避免异步加载把刚写的显式值冲掉；就绪状态变化会让
    // 在响应式作用域里调用它的效果重新执行。
    workspaceSettingsActions.claimChatAvatar = (companionID, legacySoulID) => {
      if (!settings.ready() || !settings.mediaReady()) return
      claimChatAvatar(settings.personalization, companionID, legacySoulID)
    }
    workspaceSettingsActions.setLastSoul = settings.personalization.setLastSoul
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
    workspaceSettingsActions.setDisplayName = () => {}
    workspaceSettingsActions.setAvatar = () => {}
    workspaceSettingsActions.setSoulAvatar = () => false
    workspaceSettingsActions.soulAvatar = () => ""
    workspaceSettingsActions.claimChatAvatar = () => {}
    workspaceSettingsActions.setLastSoul = () => {}
    setWorkspaceLastSoul(undefined)
    workspaceSettingsActions.setChatBackground = () => {}
    workspaceSettingsActions.setHomeBackground = () => {}
    workspaceSettingsActions.setWallpaperDim = () => {}
  })

  return null
}

function RailSettingsFoot(props: { onOpen: () => void; railExpanded?: boolean }) {
  const language = useLanguage()
  // 侧栏展开时按钮自带标题文字；收起后只剩头像，用 V2 气泡补回名称。
  const tip = createV2Tooltip({
    label: () => (props.railExpanded ? undefined : language.t("settings.title")),
    placement: "top",
  })
  const initial = () => workspaceProfile.displayName().trim().slice(0, 1) || "U"
  return (
    <div class="gui-v2-rail-foot">
      <button
        type="button"
        class="gui-v2-rail-control gui-v2-rail-settings"
        data-action="open-settings"
        aria-label={language.t("settings.title")}
        {...tip.trigger}
        onClick={props.onOpen}
      >
        <span class="gui-v2-rail-avatar" aria-hidden="true">
          <Show when={workspaceProfile.avatar()} fallback={initial()}>
            {(src) => <img src={src()} alt="" />}
          </Show>
        </span>
        <span class="gui-v2-rail-label">{language.t("settings.title")}</span>
      </button>
      {tip.tooltip()}
    </div>
  )
}

function SchemeStrip() {
  const language = useLanguage()
  const theme = useTheme()
  return (
    <div
      class="gui-v2-scheme-strip"
      role="group"
      aria-label={language.t("settings.general.row.colorScheme.title")}
    >
      <For each={["system", "light", "dark"] as const}>
        {(item) => (
          <button
            type="button"
            data-value={item}
            aria-pressed={theme.colorScheme() === item}
            onClick={() => theme.setColorScheme(item)}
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
    serverKey?: string
    directory?: string
    servers?: SettingsServersProps
    localCode?: boolean
    sessionID?: string
    mobileGateway?: MobileGatewayBridge
    connectIntent: boolean
    onConnectHandled: () => void
    onNavigate: (section: WorkspaceSettingsSection) => void
    onClose: () => void
  },
) {
  const language = useLanguage()
  const pet = useContext(WorkspacePetContext)
  const closeTip = createV2Tooltip({ label: () => language.t("common.close"), placement: "top" })
  const [query, setQuery] = createSignal("")
  let content!: HTMLElement
  let dialog!: HTMLDialogElement
  let focusFrame: number | undefined
  onCleanup(() => {
    if (focusFrame !== undefined) cancelAnimationFrame(focusFrame)
  })
  const groups = () => SETTINGS_GROUPS.map((group) => ({
    title: group.title,
    items: group.items.filter((item) => (item.value !== "servers" || !!props.servers) &&
      (item.value !== "mobileGateway" || !!props.mobileGateway)),
  }))
  const entries = (): SettingSearchEntry<WorkspaceSettingsSection>[] => {
    const panes: SettingSearchEntry<WorkspaceSettingsSection>[] = groups().flatMap((group) =>
      group.items.map((item) => ({
        section: item.value,
        title: t(item.label),
        pane: t(item.label),
        aliases: item.value === "partners" ? `${t(group.title)} Code Soul 头像 avatar` : t(group.title),
      })),
    )
    const row = (section: WorkspaceSettingsSection, title: string, aliases?: string) => {
      const pane = panes.find((entry) => entry.section === section)
      if (pane) panes.push({ section, title, pane: pane.title, aliases, row: true })
    }
    row("general", language.t("settings.general.row.displayName.title"), "昵称 名字 name nickname")
    row("general", language.t("settings.general.row.avatar.title"), "头像 avatar")
    if (pet) row("general", language.t("settings.general.row.petEnabled.title"), "赤 赤豆 桌宠 desktop pet token baby")
    row("general", language.t("settings.general.row.releaseNotes.title"), "新功能 发行说明 release notes")
    if (props.client) row("general", settingsCodeT("composer.title"), "输入提示 下一步 Tab 独立模型 suggestion")
    if (props.checkDesktopUpdate) {
      row("general", t("desktop.update.check"), "更新 update")
      for (const key of ["desktop.notify.general", "desktop.notify.approval", "desktop.notify.error"] as const) row("general", t(key))
    }
    row("appearance", language.t("settings.general.row.colorScheme.title"), "深色 浅色 dark light")
    row("appearance", language.t("settings.general.row.theme.title"), "配色 theme")
    row("appearance", t("settings.appearance.fonts"))
    for (const key of ["uiFont", "font", "terminalFont", "fontSize"] as const) {
      row("appearance", language.t(`settings.general.row.${key}.title`), "字体 font")
    }
    row("appearance", language.t("settings.general.row.chatBackground.title"), "聊天 壁纸 wallpaper")
    row("appearance", language.t("settings.general.row.homeBackground.title"), "首页壁纸 首页 壁纸 wallpaper")
    row("appearance", language.t("settings.general.row.wallpaperDim.title"), "壁纸 wallpaper")
    row("providers", language.t("provider.custom.title"), "OAuth API Key 模型")
    row("models", language.t("settings.models.title"), "可见性 隐藏 visibility")
    for (const key of ["soul", "identity", "user", "memory"] as const) row("files", t(`settings.files.${key}`))
    if (props.localCode && props.directory) row("files", t("settings.files.project"), "Soul RedSpace.md")
    row("code", t("settings.code.agents"), "agent 智能体")
    row("general", language.t("settings.general.section.sounds"), "音效 声音 提示音 sounds")
    for (const sound of ["agent", "permissions", "errors"] as const) {
      row("general", language.t(`settings.general.sounds.${sound}.title`), "音效 声音 通知 sound")
    }
    row("appearance", t("compose.fullTiming"), "步骤 详细 用量 耗时 密度")
    row("appearance", t("compose.contrast"), "壁纸 对比度 阅读 wallpaper")
    row("code", settingsCodeT("tiers.title"), "subagent effort 双模型 推理强度")
    for (const role of ["explore", "execute"] as const) {
      const names = [settingsCodeT(`tiers.${role}.light`), settingsCodeT(`tiers.${role}.strong`)]
      row("code", role, names.join(" ") + (role === "execute" ? " 常规 攻坚 执行" : " 探索 轻量 更强"))
    }
    row("code", settingsCodeT("tools.limit"), "并行工具 并发 工具并发 并行读取 parallel")
    row("code", settingsCodeT("shell.title"), "终端 shell")
    for (const item of ["skills", "commands", "tools", "instructions"] as const) {
      row("code", settingsCodeT(`inventory.${item}`), item === "instructions" ? "注入的指令 指令文件 instructions" : item)
    }
    row("code", t("settings.code.permissions"))
    for (const key of ["edit", "bash", "webfetch"] as const) row("code", t(`settings.code.permissions.${key}`))
    row("code", t("settings.code.mcp"), "MCP")
    row("mobileGateway", t("settings.mobileGateway.qrTitle"), "局域网 手机 安卓 Wi-Fi LAN Android QR")
    row("service", settingsServiceT("status.version"), "版本 version")
    row("service", settingsServiceT("upgrade.label"), "升级 update upgrade")
    row("service", settingsServiceT("restart.label"), "重启 restart")
    row("service", settingsServiceT("diagnostics.title"), "诊断 diagnostics lsp formatter")
    row("keys", t("settings.keys.send"), "发送键 回车 enter send keyboard")
    for (const shortcut of workspaceShortcuts) {
      row("keys", t(shortcut.label), shortcut.label === "settings.keys.voice" ? "麦克风 录音 语音 microphone" :
        shortcut.label === "settings.keys.search" ? "会话搜索 搜索会话 查找 search" : "")
    }
    row("keys", t("settings.keys.commands"), "自定义命令 斜杠命令 命令模板 slash custom")
    for (const entry of panes) {
      if (!entry.row) continue
      const local = entry.section === "appearance" ||
        (entry.section === "general" && entry.title !== settingsCodeT("composer.title")) ||
        (entry.section === "keys" && entry.title !== t("settings.keys.commands"))
      const inventory = (["skills", "commands", "tools", "instructions"] as const)
        .some((key) => entry.section === "code" && entry.title === settingsCodeT(`inventory.${key}`))
      const scope = local ? t("compose.scopeLocal") : inventory ? t("compose.scopeDirectory") : entry.title === t("settings.code.mcp")
        ? t("compose.scopeDirectory") + " / " + t("compose.scopeServer")
        : ["keys", "code", "service", "general"].includes(entry.section) ? t("compose.scopeServer") : undefined
      if (scope) entry.pane += " · " + scope
    }
    return panes
  }
  const searching = () => query().trim().length > 0
  const results = createMemo(() => findSettings(query(), entries()))
  const visibleGroups = () => groups().map((group) => ({
    ...group,
    items: group.items.filter((item) => !searching() || results().some((result) => result.section === item.value)),
  })).filter((group) => group.items.length > 0)

  function navigate(section: WorkspaceSettingsSection, title?: string) {
    const focusResult = searching()
    setQuery("")
    props.onNavigate(section)
    if (!focusResult) return
    if (focusFrame !== undefined) cancelAnimationFrame(focusFrame)
    focusFrame = requestAnimationFrame(() => {
      focusFrame = undefined
      const wanted = title && [...content.querySelectorAll<HTMLElement>(
        ".gui-v2-settings-row-label, .gui-v2-settings-group-head h3, [data-settings-search-title]",
      )].find((el) => (el.dataset.settingsSearchTitle ?? el.textContent?.trim()) === title)
      const row = wanted && (wanted.closest<HTMLElement>('[data-component="settings-row"], [data-settings-search-title]') ?? wanted)
      const focus = row && row.querySelector<HTMLElement>('input:not([hidden]):not(:disabled), select:not(:disabled), button:not(:disabled)')
      const target = focus || row || content
      if (target === row) target.tabIndex = -1
      // A group title at the bottom edge would leave every matching control off-screen.
      target.scrollIntoView({ block: target.matches(".gui-v2-settings-group-head h3") ? "start" : "nearest" })
      target.focus({ preventScroll: true })
      if (row) {
        const inventory = row.closest("details.gui-v2-settings-inventory")
        if (inventory instanceof HTMLDetailsElement) inventory.open = true
        row.dataset.searchHit = ""
        setTimeout(() => delete row.dataset.searchHit, 1800)
      }
    })
  }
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
        <div class="gui-v2-settings-brand">
          <span class="gui-v2-settings-brand-icon" aria-hidden="true"><Icon name="settings-gear" /></span>
          <h2 id="gui-v2-settings-title">{language.t("settings.title")}</h2>
        </div>
        <label class="gui-v2-settings-search">
          <Icon name="magnifying-glass" />
          <input
            type="search"
            data-slot="settings-search"
            aria-label={t("settings.search.label")}
            placeholder={t("settings.search.label")}
            value={query()}
            onInput={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (isImeKey(event) || !searching()) return
              if (event.key === "Escape") {
                event.preventDefault()
                setQuery("")
              }
              if (event.key === "Enter") {
                const first = results()[0]
                if (first) {
                  event.preventDefault()
                  navigate(first.section, first.row ? first.title : undefined)
                }
              }
            }}
          />
        </label>
        <button
          type="button"
          class="gui-v2-settings-icon-button"
          aria-label={language.t("common.close")}
          {...closeTip.trigger}
          onClick={() => dialog.close()}
        >
          <Icon name="close" />
        </button>
        {closeTip.tooltip()}
      </header>
      <div class="gui-v2-settings-layout">
        <nav class="gui-v2-settings-nav" aria-label={language.t("settings.title")}>
          <For each={visibleGroups()}>
            {(group) => (
              <section class="gui-v2-settings-nav-group" aria-label={t(group.title)}>
                <h3>{t(group.title)}</h3>
                <For each={group.items}>
                  {(item) => (
                    <button
                      type="button"
                      data-section={item.value}
                      aria-current={!searching() && props.section === item.value ? "page" : undefined}
                      onClick={() => navigate(item.value)}
                    >
                      <Show when={item.icon === "bell"} fallback={<Icon name={item.icon === "bell" ? "bullet-list" : item.icon} />}>
                        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" aria-hidden="true">
                          <path d="M4 14h12l-1.5-2V8.5a4.5 4.5 0 0 0-9 0V12L4 14Zm4 2a2 2 0 0 0 4 0M10 4V2.5" />
                        </svg>
                      </Show>
                      <span>{t(item.label)}</span>
                    </button>
                  )}
                </For>
              </section>
            )}
          </For>
        </nav>
        <section class="gui-v2-settings-content" ref={content} tabIndex={-1}>
          <Show when={!searching()} fallback={
            <div class="gui-v2-settings-search-results" data-slot="settings-search-results">
              <h3>{t("settings.search.results")}</h3>
              <Show when={results().length} fallback={<p class="gui-v2-settings-note" role="status">{t("settings.search.empty")}</p>}>
                <ul aria-label={t("settings.search.results")}>
                  <For each={results()}>
                    {(result) => (
                      <li>
                        <button type="button" onClick={() => navigate(result.section, result.row ? result.title : undefined)}>
                          <span>{result.title}</span>
                          <Show when={result.row}><small>{result.pane}</small></Show>
                        </button>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </div>
          }>
            <Switch>
              <Match when={props.section === "reminders"}>
                <Show when={props.client?.global?.reminder} keyed fallback={<p role="status">{t("loading")}</p>}>
                  {(api) => (
                    <Suspense fallback={<p role="status">{t("loading")}</p>}>
                      <ReminderSettingsPanel api={api} />
                    </Suspense>
                  )}
                </Show>
              </Match>
              <Match when={props.section === "mobileGateway"}>
                <Show when={props.mobileGateway} keyed>
                  {(bridge) => <SettingsMobileGateway bridge={bridge} directory={props.directory} sessionID={props.sessionID} />}
                </Show>
              </Match>
              <Match when={props.section === "servers"}>
                <Show when={props.servers} keyed fallback={<p role="status">{t("loading")}</p>}>
                  {(servers) => <SettingsServers {...servers} />}
                </Show>
              </Match>
              <Match when={props.section === "general"}>
                <GeneralSection
                  desktop={!!props.checkDesktopUpdate}
                  client={props.client}
                  directory={props.directory}
                  serverKey={props.serverKey}
                />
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
                <Show when={props.client} keyed fallback={<p role="status">{t("loading")}</p>}>
                  {(client) => <SettingsSouls client={client} />}
                </Show>
              </Match>
              <Match when={props.section === "partners"}>
                <Show when={props.client} keyed fallback={<p role="status">{t("loading")}</p>}>
                  {(client) => <SettingsCodePartners client={client} />}
                </Show>
              </Match>
              <Match when={props.section === "files"}>
                <Show when={props.client} keyed fallback={<p role="status">{t("loading")}</p>}>
                  {(client) => <SettingsFiles client={client} directory={props.localCode ? props.directory : undefined} />}
                </Show>
              </Match>
              <Match when={props.section === "keys"}>
                <SettingsKeys client={props.client} directory={props.directory} />
              </Match>
              <Match when={props.section === "code"}>
                <Show when={props.client} keyed fallback={<p role="status">{t("loading")}</p>}>
                  {(client) => <SettingsCode client={client} serverKey={props.serverKey} directory={props.directory} />}
                </Show>
              </Match>
              <Match when={props.section === "service"}>
                <Show when={props.client} keyed fallback={<p role="status">{t("loading")}</p>}>
                  {(client) => <SettingsService client={client} directory={props.directory} />}
                </Show>
              </Match>
              <Match when={props.section === "models"}>
                <ModelsSection client={props.client} />
              </Match>
            </Switch>
          </Show>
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
      <SettingsGroup scope="local">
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

function GeneralSection(props: { desktop: boolean; client?: OpencodeClient; directory?: string; serverKey?: string }) {
  const language = useLanguage()
  const settings = useSettings()
  const pet = useContext(WorkspacePetContext)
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
    <SettingsPanel title={language.t("settings.tab.general")} slot="settings-general">
      <SettingsGroup scope="local">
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
        <SettingsGroup scope="local">
          <SettingsRow label={t("desktop.notify.general")}>
            <SettingsSwitch
              label={t("desktop.notify.general")}
              checked={notifications.agent()}
              onChange={(checked) => notifications.setAgent(checked)}
            />
          </SettingsRow>
          <SettingsRow label={t("desktop.notify.approval")}>
            <SettingsSwitch
              label={t("desktop.notify.approval")}
              checked={notifications.permissions()}
              onChange={(checked) => notifications.setPermissions(checked)}
            />
          </SettingsRow>
          <SettingsRow label={t("desktop.notify.error")}>
            <SettingsSwitch
              label={t("desktop.notify.error")}
              checked={notifications.errors()}
              onChange={(checked) => notifications.setErrors(checked)}
            />
          </SettingsRow>
        </SettingsGroup>
      </Show>
      <SettingsGroup scope="local">
        <Show when={pet}>
          <SettingsRow
            label={language.t("settings.general.row.petEnabled.title")}
            hint={language.t("settings.general.row.petEnabled.description")}
          >
            <SettingsSwitch
              action="settings-desktop-pet"
              label={language.t("settings.general.row.petEnabled.title")}
              checked={settings.general.petEnabled()}
              onChange={(checked) => settings.general.setPetEnabled(checked)}
            />
          </SettingsRow>
          <Show when={pet?.baby}>{(baby) => (
            <BabyBook controller={baby()} petEnabled={settings.general.petEnabled()} />
          )}</Show>
        </Show>
        <SettingsRow label={language.t("settings.general.row.releaseNotes.title")} hint={language.t("settings.general.row.releaseNotes.description")}>
          <SettingsSwitch
            action="settings-release-notes"
            label={language.t("settings.general.row.releaseNotes.title")}
            checked={settings.general.releaseNotes()}
            onChange={(checked) => settings.general.setReleaseNotes(checked)}
          />
        </SettingsRow>
      </SettingsGroup>
      <Show when={props.client} keyed>
        {(client) => (
          <SettingsGroup scope="server">
            <SettingsComposer client={client} directory={props.directory} serverKey={props.serverKey} />
          </SettingsGroup>
        )}
      </Show>
      <SoundsSection />
    </SettingsPanel>
  )
}

const FONT_SIZES = [12, 13, 14, 15, 16, 17, 18, 20] as const

function AppearanceSection() {
  const language = useLanguage()
  const { appearance } = useSettings()
  return (
    <SettingsPanel title={language.t("settings.general.section.appearance")} slot="settings-appearance">
      <SettingsGroup scope="local" title={language.t("settings.general.row.theme.title")}>
        <WorkspaceThemeGallery
          label={language.t("settings.general.row.theme.title")}
          hint={language.t("settings.general.row.theme.description")}
        />
      </SettingsGroup>
      <SettingsGroup scope="local" title={t("settings.appearance.wallpaper")}>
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
              aria-valuetext={`${workspaceAppearance().wallpaperDim}%`}
              style={{ "--dim-progress": `${(workspaceAppearance().wallpaperDim / 60) * 100}%` }}
              onInput={(event) => workspaceSettingsActions.setWallpaperDim(Number(event.currentTarget.value))}
            />
            <output>{workspaceAppearance().wallpaperDim}%</output>
          </span>
        </SettingsRow>
        <SettingsRow label={t("compose.contrast")}>
          <SettingsSwitch action="reader-contrast" label={t("compose.contrast")} checked={appearance.readerContrast()}
            onChange={(value) => appearance.setReaderContrast(value)} />
        </SettingsRow>
        <div class="reader-wallpaper-sample" data-slot="wallpaper-sample" data-contrast={appearance.readerContrast() || undefined}
          style={{
            "background-image": `url(${JSON.stringify(workspaceAppearance().chatBackground || workspaceAppearance().homeBackground)})`,
            "--sample-veil": `${workspaceAppearance().wallpaperDim}%`,
          }}>
          <div>
            <strong>{t("compose.sample")}</strong>
            <small>{t("compose.meta")} · src/main.ts</small>
            <span>{t("reader.draft.placeholder")}</span>
          </div>
        </div>
      </SettingsGroup>
      <SettingsGroup scope="local" title={t("settings.appearance.fonts")}>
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
        <SettingsRow label={language.t("settings.general.row.fontSize.title")} hint={language.t("settings.general.row.fontSize.description")}>
          <select
            class="gui-v2-settings-select"
            data-action="settings-font-size"
            aria-label={language.t("settings.general.row.fontSize.title")}
            value={String(appearance.fontSize())}
            onChange={(event) => appearance.setFontSize(Number(event.currentTarget.value))}
          >
            <For each={FONT_SIZES}>{(size) => <option value={String(size)}>{`${size}px`}</option>}</For>
          </select>
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup scope="local" title={t("settings.appearance.other")}>
        <SettingsRow label={t("compose.fullTiming")}>
          <SettingsSwitch action="detailed-usage" label={t("compose.fullTiming")} checked={appearance.detailedUsage()}
            onChange={(value) => appearance.setDetailedUsage(value)} />
        </SettingsRow>
        <SettingsRow label={language.t("settings.general.row.colorScheme.title")}>
          <SchemeStrip />
        </SettingsRow>
      </SettingsGroup>
    </SettingsPanel>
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
    <SettingsRow label={props.title} hint={props.description}>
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
    </SettingsRow>
  )
}

function SoundsSection() {
  const language = useLanguage()
  const { sounds } = useSettings()
  const preview = (id: string) => workspaceSettingsActions.playSound(id)
  return (
    <SettingsGroup scope="local" title={language.t("settings.general.section.sounds")}>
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
    </SettingsGroup>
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
    <SettingsRow label={props.title} hint={props.description}>
      <select
        class="gui-v2-settings-select"
        data-action={props.action}
        aria-label={props.title}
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
    </SettingsRow>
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
