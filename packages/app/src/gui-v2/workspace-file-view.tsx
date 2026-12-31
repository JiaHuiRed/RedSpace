import { ReferenceFile } from "./reader-actions"
import { MarkedProvider } from "@redcode-ai/ui/context/marked"
import { dataUrlFromMediaValue } from "@redcode-ai/ui/pierre/media"
import { previewImage, previewMarkdown } from "./deliverable-preview-target"
import type { FileContent, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createEffect, createMemo, createSignal, Match, on, onCleanup, Show, Switch } from "solid-js"
import { projectT } from "./project-panel.strings"
import type { ReviewAnchor, ReviewDraft } from "./review-comments"
import { ReviewCode, type ReadingPosition } from "./review-code"
import { MarkdownDocument } from "./markdown-document"
import { prepareFileSyntax } from "./syntax-code"
import { navT, type NavigationAccess } from "./source-navigation"
import "./project-panel.css"
import "./markdown-prose.css"

export type FileState = { status: "idle" | "loading" | "ready" | "error"; path?: string; content?: FileContent }

export function FileView(props: {
  file: FileState
  position: ReadingPosition
  line?: number
  review?: ReviewDraft
  focus?: ReviewAnchor
  navigation?: NavigationAccess
  onRetry: (path: string) => void
}) {
  const content = () => (props.file.status === "ready" ? props.file.content : undefined)
  createEffect(
    on(
      () => props.file,
      (file) => {
        if (file.status === "loading") prepareFileSyntax(file.path)
      },
    ),
  )
  const encoded = () => {
    const value = content()
    return !!value && (value.type === "binary" || value.encoding === "base64")
  }
  return (
    <>
      <Show when={props.file.path}>
        <div class="gui-v2-project-subhead" data-slot="file-head">
          <code data-v2-tooltip={props.navigation?.workspace
            ? props.navigation.workspace + " · " + props.navigation.directory + " · " + props.file.path
            : props.file.path}>
            <Show when={props.navigation?.workspace}>{(id) => <span>{id().slice(-8)} · </span>}</Show>
            {props.file.path}
          </code>
          <Show when={props.navigation && props.file.path}>
            <ReferenceFile directory={props.navigation!.directory} path={props.file.path!} />
          </Show>
        </div>
      </Show>
      <Switch>
        <Match when={props.file.status === "idle"}>
          <p class="gui-v2-project-state" data-state="idle">
            {projectT("file.none")}
          </p>
        </Match>
        <Match when={props.file.status === "loading"}>
          <p class="gui-v2-project-state" role="status">
            {projectT("file.loading")}
          </p>
        </Match>
        <Match when={props.file.status === "error"}>
          <div class="gui-v2-project-state" data-state="error" role="alert">
            <p>{projectT("file.error")}</p>
            <button
              type="button"
              class="gui-v2-button"
              data-action="project-panel-retry-file"
              data-path={props.file.path}
              onClick={() => props.file.path && props.onRetry(props.file.path)}
            >
              {projectT("file.retry")}
            </button>
          </div>
        </Match>
      </Switch>
      <Show when={content()?.truncated}>
        <p class="gui-v2-project-notice" data-slot="truncated" role="status">
          {projectT("file.truncated")}
        </p>
      </Show>
      <Show when={content()} keyed>
        {(value) => (
          <Show
            when={!encoded()}
            fallback={
              <p
                class="gui-v2-project-state"
                data-slot="file-state"
                data-state={value.type === "binary" ? "binary" : "encoded"}
              >
                {value.type === "binary" ? projectT("file.binary") : projectT("file.encoded")}
                <Show when={value.mimeType}>
                  <span class="gui-v2-project-mime">{value.mimeType}</span>
                </Show>
              </p>
            }
          >
            <Show
              when={value.content.length > 0}
              fallback={
                !value.truncated && (
                  <p class="gui-v2-project-state" data-slot="file-state" data-state="empty">
                    {projectT("file.empty")}
                  </p>
                )
              }
            >
              <ReviewCode
                path={props.file.path!}
                content={value.content}
                source="file"
                position={props.position}
                line={props.line}
                review={props.review}
                focus={props.focus}
                navigation={props.navigation}
              />
            </Show>
          </Show>
        )}
      </Show>
    </>
  )
}

// Render source as text with the same bounded reader as the project drawer;
// do not run scripts or ask the OS for a file association on read failure.
export function WorkspaceFilePreview(props: {
  workspace?: string
  client: OpencodeClient
  directory: string
  path: string
  line?: number
  expectedLine?: string
  forceSource?: boolean
  position?: ReadingPosition
}) {
  const [file, setFile] = createSignal<FileState>({ status: "loading", path: props.path })
  const [attempt, setAttempt] = createSignal(0)
  const [showSource, setShowSource] = createSignal(false)
  const [imageError, setImageError] = createSignal(false)
  const picture = () => {
    const value = file().content
    if (imageError() || !value?.content || !previewImage.test(props.path)) return
    return dataUrlFromMediaValue(value, /\.svg$/i.test(props.path) ? "svg" : "image")
  }
  const markdown = () => {
    const value = file().content
    if (previewMarkdown.test(props.path) && value && !value.truncated && value.type !== "binary" && !value.encoding)
      return value.content
  }
  const targetLine = createMemo(() => {
    if (props.expectedLine === undefined) return props.line
    const value = file().content
    if (!value || value.type === "binary" || value.encoding || value.truncated || !props.line) return
    // A text match is only a visual anchor. Symbol lookup is a separate click
    // in this current-source view, never an automatic replay of a diff lookup.
    if (value.content.split("\n")[props.line - 1]?.replace(/\r$/, "") === props.expectedLine) return props.line
  })
  const position = props.position ?? { top: 0, page: 0 }
  createEffect(
    on([() => props.client, () => props.directory, () => props.path, () => props.workspace, attempt], ([client, directory, path, workspace], previous) => {
      const request = new AbortController()
      onCleanup(() => request.abort())
      setImageError(false)
      setShowSource(false)
      if (previous) position.top = position.page = 0
      setFile({ status: "loading", path })
      void client.file.read({ directory, workspace, path }, { signal: request.signal, throwOnError: true }).then(
        ({ data }) => {
          if (!request.signal.aborted)
            setFile(data ? { status: "ready", path, content: data } : { status: "error", path })
        },
        () => {
          if (!request.signal.aborted) setFile({ status: "error", path })
        },
      )
    }),
  )
  return (
    <div class="gui-v2-project-file gui-v2-side-file" data-component="workspace-file-preview">
      <Show when={props.expectedLine !== undefined && file().status === "ready" && targetLine() === undefined}>
        <p class="gui-v2-project-notice" role="status">
          {navT("changedLine")}
        </p>
      </Show>
      <Switch
        fallback={
          <FileView
            file={file()}
            position={position}
            line={targetLine()}
            navigation={{ client: props.client, directory: props.directory, workspace: props.workspace }}
            onRetry={() => setAttempt((n) => n + 1)}
          />
        }
      >
        <Match when={!props.forceSource && !file().content?.truncated && file().status === "ready" && previewImage.test(props.path)}>
          <div class="gui-v2-project-subhead">
            <code>{props.path}</code>
          </div>
          <Show
            when={picture()}
            fallback={
              <p class="gui-v2-project-state" role="alert">
                {projectT("file.imageUnavailable")}
              </p>
            }
          >
            {(src) => (
              <div class="gui-v2-file-preview-body" data-slot="file-image">
                <img src={src()} alt={props.path} decoding="async" onError={() => setImageError(true)} />
              </div>
            )}
          </Show>
        </Match>
        <Match when={!props.forceSource && markdown() !== undefined}>
          <Show when={!showSource()}>
            <div class="gui-v2-project-subhead">
              <code>{props.path}</code>
            </div>
          </Show>
          <div class="gui-v2-file-preview-controls">
            <button type="button" class="gui-v2-button" onClick={() => setShowSource(!showSource())}>
              {projectT(showSource() ? "file.markdownPreview" : "file.markdownSource")}
            </button>
          </div>
          <Show
            when={!showSource()}
            fallback={
              <FileView
                file={file()}
                position={position}
                line={targetLine()}
                onRetry={() => setAttempt((n) => n + 1)}
              />
            }
          >
            <MarkedProvider deferMedia>
              <MarkdownDocument text={markdown()!} cacheKey={props.path} />
            </MarkedProvider>
          </Show>
        </Match>
      </Switch>
    </div>
  )
}
