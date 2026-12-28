import { Icon } from "@redcode-ai/ui/icon"
import { For, Show } from "solid-js"
import { CompanionPortrait } from "./companion-actions"
import { sessionStarters } from "./session-starters"
import { guiV2Locale, t } from "./strings"
import { workspaceProfile } from "./workspace-settings-profile"

const zh = guiV2Locale === "zh"

export function DailyGreeting(props: { compact?: boolean; name?: string }) {
  const user = () => workspaceProfile.displayName().trim()
  return (
    <h2 class="daily-greeting">
      <Show when={!props.compact} fallback={zh ? `和${props.name}聊聊` : `Chat with ${props.name}`}>
        {zh ? "欢迎回来" : "Welcome back"}{user() && (zh ? "，" : ", ") + user()}
        <svg viewBox="0 0 34 32" width="1em" height="1em" aria-hidden="true">
          <path fill="currentColor" d="M12 3C13.5 12 15 14 23 16C15 18 13.5 20 12 29C10.5 20 9 18 1 16C9 14 10.5 12 12 3ZM26 0Q26.7 6 33 7Q26.7 8 26 14Q25.3 8 19 7Q25.3 6 26 0ZM27 20Q27.6 24.5 32 25Q27.6 25.5 27 30Q26.4 25.5 22 25Q26.4 24.5 27 20Z" />
        </svg>
      </Show>
    </h2>
  )
}

export function WorkspaceLink() {
  const title = zh ? "选择工作区" : "Choose workspace"
  return (
    <a class="daily-workspace" data-action="choose-workspace" href="#code" aria-label={title} data-v2-tooltip={title}>
      <Icon name="folder" size="small" /><span>{title}</span><Icon name="chevron-down" size="small" />
    </a>
  )
}

export function DailyTarget(props: { name: string; avatar?: string; choose: boolean }) {
  return (
    <>
      <a class="daily-target" href="#chat" aria-label={t("catalog.people")} data-v2-tooltip={t("catalog.people")}>
        <CompanionPortrait name={props.name} src={props.avatar} />
        <span>{props.name}</span><Icon name="chevron-down" size="small" />
      </a>
      <Show when={props.choose}><WorkspaceLink /></Show>
    </>
  )
}

export function DailyStarters(props: { onPick: (text: string) => void }) {
  const starters = sessionStarters[guiV2Locale].chat.filter((item) => "icon" in item)
  return (
    <div class="daily-starters">
      <For each={starters}>
        {(item) => (
          <button type="button" data-action="seed-session-starter" onClick={() => props.onPick(item.prompt)}>
            <Icon name={item.icon} size="small" />{item.label}
          </button>
        )}
      </For>
    </div>
  )
}
