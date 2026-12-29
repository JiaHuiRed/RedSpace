// 桌面桥由宿主注入：V2 不直接读 window.api，Web 端没有 Provider 时依赖它的入口自然消失。
// Electron 侧的 preload 契约仍留在 desktop 包，这里只带共享类型。
import { createContext } from "solid-js"
import type { WeixinChatBridge } from "@/weixin-chat"

export type { WeixinChatBridge } from "@/weixin-chat"

export const WeixinChatContext = createContext<WeixinChatBridge>()

// Imports from the desktop file picker are references only when the sidecar shares its disk.
export const LocalDocumentReferenceContext = createContext<() => boolean>()
export const SelectedFilePathContext = createContext<(file: File) => string>()

export type VoicePhase = "recording" | "processing"
export type VoiceResult = { text: string } | { error: "setup" | "busy" | "device" | "empty" | "model" | "cancelled" }
export type VoiceBridge = {
  onSuspend?: (listener: () => void) => () => void
  record: (id: string, sessionID: string, onPhase: (phase: VoicePhase) => void, onAudio?: (wav: string) => void) => Promise<VoiceResult>
  finish: (id: string) => void
  cancel: (id: string) => void
}
export const VoiceContext = createContext<VoiceBridge>()
