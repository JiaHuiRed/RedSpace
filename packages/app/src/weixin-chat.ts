export type WeixinChatTarget = { directory: string; sessionID: string; companionID: string }

/** Only the displayed QR payload crosses IPC; bot credentials and reply tokens stay in main. */
export type WeixinChatStatus =
  | { phase: "idle" }
  | {
      id: string
      target: WeixinChatTarget
      phase: "starting" | "qr" | "scanned" | "pin" | "connected" | "error"
      qr?: string
      reason?: "expired" | "blocked" | "already-bound" | "network" | "auth" | "session" | "reply" | "send"
    }

export type WeixinChatBridge = {
  status(): Promise<WeixinChatStatus>
  start(target: WeixinChatTarget): Promise<WeixinChatStatus>
  pin(id: string, code: string): Promise<void>
  stop(id: string): Promise<void>
}
