import type { CompanionInfo, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createSignal, For, Show } from "solid-js"
import { Icon } from "@redcode-ai/ui/icon"
import { CompanionAvatar, CompanionCreate, CompanionMenu } from "./companion-actions"
import { t } from "./strings"
import { createV2Tooltip } from "./v2-tooltip"
import { workspaceHref, type WorkspaceEntry } from "./workspace-sessions"
import "./companion-home.css"

// The server enforces the two-companion limit on both create and import.
const capacity = 2

function House(props: { residents: number }) {
  return (
    <svg class="gui-v2-companion-house" viewBox="0 0 296 150" fill="none" aria-hidden="true">
      <circle cx="220" cy="52" r="30" fill="var(--house-halo)" />
      <g stroke="var(--house-ink)" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
        <path d="M35 128h236M63 127c-9-12-11-19-11-30m11 30c7-11 10-17 10-24m171 24c-2-9-8-13-13-16m13 16c1-13 7-19 13-24" />
        <path d="M102 79v48h105V79" fill="var(--house-body)" />
        <path d="M183 43V27h13v27" fill="var(--house-body)" />
        <path d="m86 81 68-56 69 56H86Z" fill="var(--house-roof)" />
        <path d="M102 85h105m-70 42v-23a17 17 0 0 1 34 0v23M133 127h43m-50 7h56" />
        <path d="M161 112h1" stroke-width="2" />
        <rect class="gui-v2-house-window" data-lit={props.residents >= 1 ? "" : undefined} x="112" y="95" width="17" height="18" rx="2" />
        <rect class="gui-v2-house-window" data-lit={props.residents >= 2 ? "" : undefined} x="179" y="95" width="17" height="18" rx="2" />
        <path d="M120.5 95v18m-8.5-9h17m58.5-9v18m-8.5-9h17m-88-38h12m63 0h15m-54-17h24" />
      </g>
      <path d="M65 49h12m-6-6v12m170 22h9m-4.5-4.5v9" stroke="var(--house-ink)" stroke-width="1.2" stroke-linecap="round" />
    </svg>
  )
}

export function CompanionHome(props: {
  items: WorkspaceEntry[]
  client?: OpencodeClient
  onCreated: (profile: CompanionInfo) => void
}) {
  const [renamed, setRenamed] = createSignal<Record<string, string>>({})
  const [menuID, setMenuID] = createSignal<string>()
  const [createError, setCreateError] = createSignal<string>()
  const vacant = () => props.items.length < capacity
  return (
    <section class="gui-v2-companion-home" aria-label={t("companion.home.title")} data-count={props.items.length}>
      <header class="gui-v2-companion-home-head">
        <div class="gui-v2-companion-home-copy">
          <span class="gui-v2-home-plaque"><i aria-hidden="true" />{t("companion.home.plaque")}</span>
          <h2>{t("companion.home.title")}</h2>
          <p>{t("companion.home.hint")}</p>
        </div>
        <House residents={props.items.length} />
      </header>
      <ul class="gui-v2-catalog-grid gui-v2-companion-rooms">
        <For each={props.items}>
          {(item, index) => {
            const name = () => renamed()[item.id] ?? item.title
            const tip = createV2Tooltip({ label: () => `${t("companion.home.enter")} · ${name()}` })
            return (
              <li class="gui-v2-companion-room" data-entry-id={item.id}>
                <a class="gui-v2-catalog-entry" href={workspaceHref("chat", item.id)} {...tip.trigger}>
                  <span class="gui-v2-companion-room-plaque" aria-hidden="true">
                    <i />{String(index() + 1).padStart(2, "0")}
                  </span>
                  <div class="gui-v2-companion-room-portrait">
                    <CompanionAvatar client={props.client} companionID={item.id} soulID={item.detail} name={name()} />
                  </div>
                  <span class="gui-v2-item-title">{name()}</span>
                  <span class="gui-v2-companion-room-enter">{t("companion.home.enter")}<Icon name="chevron-right" /></span>
                </a>
                <Show when={props.client} keyed>
                  {(client) => (
                    <CompanionMenu
                      client={client}
                      companionID={item.id}
                      open={menuID() === item.id}
                      onOpenChange={(open) => setMenuID((current) => open ? item.id : current === item.id ? undefined : current)}
                      name={name()}
                      onRenamed={(name) => setRenamed((current) => ({ ...current, [item.id]: name }))}
                    />
                  )}
                </Show>
                {tip.tooltip()}
              </li>
            )
          }}
        </For>
        <Show when={vacant()}>
          <li class="gui-v2-companion-room gui-v2-companion-room-vacant" data-slot="companion-vacancy">
            <svg class="gui-v2-companion-vacant-icon" viewBox="0 0 38 42" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">
              <path d="M8 37V16a11 11 0 0 1 22 0v21M4 37h30m-24 4h18m-4-17h1" stroke-linecap="round" />
            </svg>
            <strong>{t(props.items.length ? "companion.home.vacant" : "companion.home.empty")}</strong>
            <span>{t("companion.home.vacantHint")}</span>
            <Show when={props.client} keyed>
              {(client) => (
                <CompanionCreate
                  client={client}
                  onCreated={props.onCreated}
                  onError={setCreateError}
                />
              )}
            </Show>
            <Show when={createError()}>{(message) => <small role="alert">{message()}</small>}</Show>
          </li>
        </Show>
      </ul>
    </section>
  )
}
