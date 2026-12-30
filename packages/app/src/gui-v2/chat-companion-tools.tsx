// Chat 标题栏的伙伴工具菜单：微信接力只在桌面桥与会话条件满足时出现，梦境日记始终可读。
// 微信目标在打开弹层时快照，之后切换会话不会改绑。
import { Show, createSignal, useContext } from "solid-js"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import type { WeixinChatTarget } from "@/weixin-chat"
import { WeixinChatContext } from "./desktop-bridge"
import { DreamDiary } from "./dream-diary"
import { WeixinRelayDialog } from "./weixin-relay-dialog"
import { chatToolsT as t } from "./chat-companion-tools.strings"
import "./chat-companion-tools.css"

export type ChatCompanionToolsProps = {
  client: OpencodeClient
  directory: string
  sessionID: string
  companionID: string
  companionName?: string
  session: { parentID?: string; time?: { archived?: number }; companionID?: string }
  model?: { providerID: string; modelID: string }
}

export function ChatCompanionTools(props: ChatCompanionToolsProps) {
  const bridge = useContext(WeixinChatContext)
  const [open, setOpen] = createSignal(false)
  const [relay, setRelay] = createSignal<WeixinChatTarget>()
  const [dreams, setDreams] = createSignal(false)

  // V1 的接力只对当前伙伴自己的未归档根 Chat 会话开放。会话带 companionID 时核对归属，
  // 不带的精简形状由宿主按会话挂载保证（标题栏本来只属于一个伙伴的会话）。
  const relayAvailable = () =>
    !!bridge &&
    !props.session.parentID &&
    props.session.time?.archived === undefined &&
    (props.session.companionID === undefined || props.session.companionID === props.companionID)

  return (
    <div class="gui-v2-chat-tools" data-slot="chat-companion-tools">
      <button
        type="button"
        class="gui-v2-chat-tools-trigger"
        data-action="chat-companion-tools"
        aria-label={t(relayAvailable() ? "menu.label" : "dreams.title")}
        data-v2-tooltip={t(relayAvailable() ? "menu.label" : "dreams.title")}
        aria-haspopup={relayAvailable() ? "menu" : "dialog"}
        aria-expanded={relayAvailable() ? open() : dreams()}
        onClick={() => relayAvailable() ? setOpen((value) => !value) : setDreams(true)}
      >
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          stroke-width="1.65" stroke-linejoin="round" aria-hidden="true">
          <path d="M10 3a9 9 0 1 0 11 11A8 8 0 0 1 10 3Z" />
          <path d="m17 2 1 3 3 1-3 1-1 3-1-3-3-1 3-1Z" />
        </svg>
      </button>
      <Show when={open() && relayAvailable()}>
        <div class="gui-v2-chat-tools-menu" role="menu">
          <Show when={relayAvailable()}>
            <button
              type="button"
              role="menuitem"
              data-action="weixin-relay-open"
              onClick={() => {
                const target: WeixinChatTarget = {
                  directory: props.directory,
                  sessionID: props.sessionID,
                  companionID: props.companionID,
                }
                setOpen(false)
                setRelay(target)
              }}
            >
              {t("weixin.entry")}
            </button>
          </Show>
          <button
            type="button"
            role="menuitem"
            data-action="dream-diary-open"
            onClick={() => {
              setOpen(false)
              setDreams(true)
            }}
          >
            {t("dreams.title")}
          </button>
        </div>
      </Show>
      <Show when={relay()}>
        {(target) => (
          <WeixinRelayDialog
            target={target()}
            companionName={props.companionName}
            onClose={() => setRelay(undefined)}
          />
        )}
      </Show>
      <Show when={dreams()}>
        <DreamDiary
          client={props.client}
          directory={props.directory}
          companionID={props.companionID}
          companionName={props.companionName}
          model={props.model}
          onClose={() => setDreams(false)}
        />
      </Show>
    </div>
  )
}
