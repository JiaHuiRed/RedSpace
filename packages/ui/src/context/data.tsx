import type { Message, Session, Part, SnapshotFileDiff, SessionStatus, Provider } from "@redcode-ai/sdk/v2"
import { createSimpleContext } from "./helper"
import { PreloadMultiFileDiffResult } from "@pierre/diffs/ssr"

export type NormalizedProviderListResponse = {
  all: Map<string, Provider>
  default: {
    [key: string]: string
  }
  connected: Array<string>
}

type Data = {
  agent?: {
    name: string
    color?: string
  }[]
  provider?: NormalizedProviderListResponse
  session: Session[]
  session_status: {
    [sessionID: string]: SessionStatus
  }
  session_diff: {
    [sessionID: string]: SnapshotFileDiff[]
  }
  session_diff_preload?: {
    [sessionID: string]: PreloadMultiFileDiffResult<any, undefined>[]
  }
  message: {
    [sessionID: string]: Message[]
  }
  part: {
    [messageID: string]: Part[]
  }
  part_text_accum_delta?: {
    [partID: string]: string
  }
}

export type NavigateToSessionFn = (sessionID: string) => void

export type SessionHrefFn = (sessionID: string) => string

export type LoadToolAttachment = (request: {
  sessionID: string
  messageID: string
  partID: string
  index: number
  variant?: "thumbnail"
  signal: AbortSignal
}) => Promise<Blob | undefined>

export type TtsConfig = {
  apiKey: string
  voice: string
  enabled: boolean
}

export const { use: useData, provider: DataProvider } = createSimpleContext({
  name: "Data",
  init: (props: {
    data: Data
    directory: string
    ttsConfig?: TtsConfig
    onNavigateToSession?: NavigateToSessionFn
    onSessionHref?: SessionHrefFn
    loadToolAttachment?: LoadToolAttachment
  }) => {
    return {
      get store() {
        return props.data
      },
      get directory() {
        return props.directory
      },
      get ttsConfig() {
        return props.ttsConfig
      },
      navigateToSession: props.onNavigateToSession,
      sessionHref: props.onSessionHref,
      loadToolAttachment: props.loadToolAttachment,
    }
  },
})
