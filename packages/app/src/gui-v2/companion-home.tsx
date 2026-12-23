import type { CompanionInfo, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createSignal, For, Show } from "solid-js"
import { Icon } from "@redcode-ai/ui/icon"
import { CompanionAvatar, CompanionCreate, CompanionMenu } from "./companion-actions"
import { CompanionCottage, cottageCapacity } from "./companion-cottage"
import { t } from "./strings"
import { createV2Tooltip } from "./v2-tooltip"
import { workspaceHref, type WorkspaceEntry } from "./workspace-sessions"
import "./companion-home.css"

export function CompanionHome(props: {
  items: WorkspaceEntry[]
  client?: OpencodeClient
  onCreated: (profile: CompanionInfo) => void
}) {
  const [renamed, setRenamed] = createSignal<Record<string, string>>({})
  const [menuID, setMenuID] = createSignal<string>()
  const [createError, setCreateError] = createSignal<string>()
  const vacant = () => props.items.length < cottageCapacity
  return (
    <section class="gui-v2-companion-home" aria-label={t("companion.home.title")} data-count={props.items.length}>
      <CompanionCottage residents={props.items.length} />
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
            <Show when={props.items.length > 0}><span>{t("companion.home.vacantHint")}</span></Show>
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
