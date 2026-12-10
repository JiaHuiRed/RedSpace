import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import type { SyntaxLine } from "@redcode-ai/ui/pierre/source-syntax"
import "./syntax-colors.css"

type SyntaxTarget = { path?: string; language?: string }
export type SyntaxRow = { index: number; text: string; prefix?: string }
export type SyntaxGroup = { rows: SyntaxRow[]; context?: string[] }
type SyntaxRequest = { groups: SyntaxGroup[]; target: SyntaxTarget }

const MAX_LINE_LENGTH = 2400
const MAX_CACHED_PAGES = 8
const PREVIEW_HIGHLIGHT_WAIT_MS = 900
const CODE_PREVIEW = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|css|scss|less|html?|jsonc?|ya?ml|toml|py|rb|rs|go|java|kt|kts|cs|cpp|cc|cxx|[ch]|hpp|swift|php|lua|gd|sh|bash|zsh|ps1|sql|xml|svg)$/i

// Key by exact source and destination, not mtime or path alone. Only retain
// bounded file pages, not tool output or the entire file.
const previewCache = new Map<string, SyntaxLine[][]>()

function rememberPreview(key: string, tokens: SyntaxLine[][]) {
  previewCache.delete(key)
  previewCache.set(key, tokens)
  if (previewCache.size > MAX_CACHED_PAGES) previewCache.delete(previewCache.keys().next().value!)
}

export function prepareFileSyntax(path?: string) {
  if (!path || !CODE_PREVIEW.test(path)) return
  void import("@redcode-ai/ui/pierre/source-syntax").then(({ prepareSourceSyntax }) => prepareSourceSyntax()).catch(() => {})
}

export function createSyntax(read: () => SyntaxRequest | undefined, filePreview = false) {
  const prepared = createMemo(() => {
    const request = read()
    if (!request?.groups.length) return
    // Preserve row indices and leave huge individual lines readable as plain text.
    const clean = (line: string) => line.length > MAX_LINE_LENGTH ? "" : line.replace(/\r$/, "")
    const chunks = request.groups.map(({ rows, context }) =>
      [...(context ?? []), ...rows.map((row) => row.text)].map(clean).join("\n"),
    )
    const hold = filePreview && CODE_PREVIEW.test(request.target.path ?? "") &&
      chunks.length === 1 && chunks[0]!.length <= 64 * 1024
    const key = hold ? JSON.stringify([request.target.path, chunks]) : undefined
    return { request, chunks, key }
  })
  const [result, setResult] = createSignal<{ page: ReturnType<typeof prepared>; lines?: Map<number, SyntaxLine> }>()
  createEffect(on(prepared, (page) => {
    if (!page) {
      setResult(undefined)
      return
    }
    const { request, chunks, key } = page
    const publish = (colored?: SyntaxLine[][]) => {
      if (!colored) return setResult({ page })
      const next = new Map<number, SyntaxLine>()
      for (const [i, { rows, context }] of request.groups.entries()) {
        const tokens = colored[i]
        if (!tokens) continue
        for (const [j, row] of rows.entries()) {
          const line = tokens[(context?.length ?? 0) + j]
          if (row.index < 0 || !line?.length || !row.text || row.text.length > MAX_LINE_LENGTH) continue
          const rendered = line.map((token) => token.content).join("")
          // The original text remains the source of truth for selection and copying.
          if (rendered === row.text) next.set(row.index, line)
          else if (rendered + "\r" === row.text) next.set(row.index, [...line, { content: "\r" }])
        }
      }
      setResult({ page, lines: next })
    }
    const cached = key === undefined ? undefined : previewCache.get(key)
    if (key !== undefined && cached) {
      rememberPreview(key, cached)
      publish(cached)
      return
    }
    let current = true
    // Keep the pane and its scroll geometry, but don't paint an uncolored frame
    // during a normal highlight request. Slow or failed requests remain readable.
    const timer = key === undefined ? undefined : setTimeout(() => publish(), PREVIEW_HIGHLIGHT_WAIT_MS)
    onCleanup(() => {
      current = false
      clearTimeout(timer)
    })
    void import("@redcode-ai/ui/pierre/source-syntax").then(({ sourceSyntax }) => sourceSyntax(chunks, request.target)).then((colored) => {
      if (key !== undefined && colored) rememberPreview(key, colored)
      if (current) publish(colored)
    }).catch(() => {
      if (current) publish()
    }).finally(() => clearTimeout(timer))
  }))
  const lines = () => {
    const value = result()
    return value?.page === prepared() ? value?.lines : undefined
  }
  return Object.assign(lines, {
    pending: () => !!prepared()?.key && result()?.page !== prepared(),
  })
}

export function SyntaxText(props: { text: string; tokens?: SyntaxLine; prefix?: string }) {
  return (
    <Show when={props.tokens} fallback={props.text}>
      {(tokens) => (
        <>
          {props.prefix}
          <For each={tokens()}>
            {(token) => <span data-syntax-token="" style={{ color: token.color }}>{token.content}</span>}
          </For>
        </>
      )}
    </Show>
  )
}

export function SyntaxPre(props: { text: string; target?: SyntaxTarget; numberedRead?: boolean; output?: boolean }) {
  const lines = () => props.text.split("\n")
  const syntax = createSyntax(() => {
    const target = props.target
    if (!target || !props.text || props.text.length > 96 * 1024) return
    const rows: SyntaxRow[] = []
    let inContent = false
    for (const [index, text] of lines().entries()) {
      if (!props.numberedRead) {
        rows.push({ index, text })
        continue
      }
      if (text === "<content>") inContent = true
      else if (text === "</content>") inContent = false
      else if (inContent) {
        const prefix = /^\d+: /.exec(text)?.[0]
        if (prefix) rows.push({ index, prefix, text: text.slice(prefix.length) })
      }
    }
    return { groups: [{ rows }], target }
  })
  return (
    <pre class="session-reader-pre gui-v2-syntax" data-slot={props.output ? "tool-output" : undefined}>
      <Show when={syntax()} fallback={props.text}>
        {(highlighted) => (
          <For each={lines()}>
            {(text, index) => (
              <>
                {index() > 0 ? "\n" : ""}
                <SyntaxText
                  text={text}
                  prefix={props.numberedRead ? /^\d+: /.exec(text)?.[0] : undefined}
                  tokens={highlighted().get(index())}
                />
              </>
            )}
          </For>
        )}
      </Show>
    </pre>
  )
}
