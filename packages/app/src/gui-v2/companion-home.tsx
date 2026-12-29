import type { CompanionInfo, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js"
import { Icon } from "@redcode-ai/ui/icon"
import { CompanionAvatar, CompanionCreate, CompanionMenu } from "./companion-actions"
import { CompanionCottage, cottageCapacity } from "./companion-cottage"
import { guiV2Locale, t } from "./strings"
import { createV2Tooltip } from "./v2-tooltip"
import { workspaceHref, type WorkspaceEntry } from "./workspace-sessions"
import "./companion-home.css"

const labels = {
  en: { close: "Close companion cottage" },
  zh: { close: "关闭伙伴小屋" },
}[guiV2Locale]

export function CompanionHome(props: {
  items: WorkspaceEntry[]
  client?: OpencodeClient
  notice?: JSX.Element
  onCreated: (profile: CompanionInfo) => void
  onClose: () => void
  onRenamed: (id: string, name: string) => void
}) {
  let dialog!: HTMLDialogElement
  let pressedBackdrop = false
  const [menuID, setMenuID] = createSignal<string>()
  const [createError, setCreateError] = createSignal<string>()
  const vacant = () => props.items.length < cottageCapacity

  function close() {
    dialog.close()
    props.onClose()
  }

  onMount(() => dialog.showModal())
  onCleanup(() => { if (dialog.open) dialog.close() })

  return (
    <dialog
      ref={dialog}
      class="gui-v2-companion-home"
      aria-label={t("companion.home.title")}
      data-count={props.items.length}
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
      onPointerDown={(event) => {
        pressedBackdrop = event.target === event.currentTarget
      }}
      onClick={(event) => {
        if (pressedBackdrop && event.target === event.currentTarget) close()
        pressedBackdrop = false
      }}
    >
      <button
        type="button"
        class="gui-v2-companion-home-close"
        data-action="companion-home-close"
        aria-label={labels.close}
        autofocus
        onClick={close}
      >
        <Icon name="close" />
      </button>
      {props.notice ?? <div class="gui-v2-companion-home-scroll">
        <CompanionCottage residents={props.items.length} />
        <ul class="gui-v2-catalog-grid gui-v2-companion-rooms">
          <For each={props.items}>
            {(item, index) => {
              const tip = createV2Tooltip({ label: () => `${t("companion.home.enter")} · ${item.title}` })
              return (
                <li class="gui-v2-companion-room" data-entry-id={item.id}>
                  <a
                    class="gui-v2-catalog-entry"
                    href={workspaceHref("chat", item.id)}
                    onClick={(event) => {
                      if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) close()
                    }}
                    {...tip.trigger}
                  >
                    <span class="gui-v2-companion-room-plaque" aria-hidden="true">
                      <i />{String(index() + 1).padStart(2, "0")}
                    </span>
                    <div class="gui-v2-companion-room-portrait">
                      <CompanionAvatar client={props.client} companionID={item.id} soulID={item.detail} name={item.title} />
                    </div>
                    <span class="gui-v2-item-title">{item.title}</span>
                    <span class="gui-v2-companion-room-enter">{t("companion.home.enter")}<Icon name="chevron-right" /></span>
                  </a>
                  <Show when={props.client} keyed>
                    {(client) => (
                      <CompanionMenu
                        client={client}
                        companionID={item.id}
                        open={menuID() === item.id}
                        onOpenChange={(open) => setMenuID((current) => open ? item.id : current === item.id ? undefined : current)}
                        name={item.title}
                        onRenamed={(name) => props.onRenamed(item.id, name)}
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
      </div>}
    </dialog>
  )
}
