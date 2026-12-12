import { createContext } from "solid-js"
import type { SessionEventSource } from "./session-feed"
import type { WebQaNote } from "./webqa-annotation"
import type { HtmlPreviewTarget } from "./html-preview-path"

export type ChildTarget = { directory: string; parentID: string; childID: string; source: SessionEventSource; title?: string }
export type SourceLocation = { path: string; line: number; column: number }

export const WorkspaceInspector = createContext<{
  html(directory: string, target: HtmlPreviewTarget): void
  visualHtml?(directory: string, target: HtmlPreviewTarget): void
  registerVisualDraft?(target: { directory: string; sessionID: string }, add: (note: WebQaNote) => boolean): () => void
  file?(directory: string, path: string, line?: number): void
  localImage?(directory: string, href: string): Promise<boolean>
  openReviewSource?(directory: string, target: SourceLocation & { lineText: string }, restore: () => void): void
  navigate?(directory: string, target: SourceLocation, origin: SourceLocation): void
  construction?(directory: string, sessionID: string): void
  child(target: ChildTarget): void
  isOpen?: () => boolean
  flight?: () => void
}>()
