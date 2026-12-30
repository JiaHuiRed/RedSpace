import { createContext, type Signal } from "solid-js"
import type { BackgroundListResponse, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import type { SessionEventSource, SessionFeedRow } from "./session-feed"
import type { WebQaNote } from "./webqa-annotation"
import type { HtmlPreviewTarget } from "./html-preview-path"

export type ChildTarget = { directory: string; parentID: string; childID: string; source: SessionEventSource; title?: string }
export type SourceLocation = { path: string; line: number; column: number }

export type BackgroundView = {
  client: OpencodeClient
  directory: string
  state: { rows: BackgroundListResponse; status: "loading" | "ready" | "failed" }
}

export const WorkspaceInspector = createContext<{
  backgroundJobs?: Signal<BackgroundView | undefined>
  sessionLink?(directory: string, sessionID: string): { title: string; href: string } | undefined
  html(directory: string, target: HtmlPreviewTarget): void
  visualHtml?(directory: string, target: HtmlPreviewTarget): void
  registerVisualDraft?(target: { directory: string; sessionID: string }, add: (note: WebQaNote | { text: string }) => boolean, rows?: () => readonly SessionFeedRow[]): () => void
  file?(directory: string, path: string, line?: number): void
  localImage?(directory: string, href: string): Promise<boolean>
  openPath?(path: string): Promise<void>
  revealPath?(path: string): Promise<void>
  openReviewSource?(directory: string, target: SourceLocation & { lineText: string }, restore: () => void): void
  navigate?(directory: string, target: SourceLocation, origin: SourceLocation): void
  construction?(directory: string, sessionID: string): void
  child(target: ChildTarget): void
  isOpen?: () => boolean
  flight?: () => void
}>()
