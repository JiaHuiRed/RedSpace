import { createEffect, createSignal, For, on, onCleanup, Show } from "solid-js"
import type { SyntaxLine } from "@redcode-ai/ui/pierre/source-syntax"
import "./syntax-colors.css"

type SyntaxTarget = { path?: string; language?: string }
export type SyntaxRow = { index: number; text: string; prefix?: string }
export type SyntaxGroup = { rows: SyntaxRow[]; context?: string[] }
type SyntaxRequest = { groups: SyntaxGroup[]; target: SyntaxTarget }

const MAX_LINE_LENGTH = 2400

export function createSyntax(read: () => SyntaxRequest | undefined) {
  const [lines, setLines] = createSignal<Map<number, SyntaxLine>>()
  createEffect(on(read, (request) => {
    setLines(undefined)
    if (!request?.groups.length) return
    let current = true
    onCleanup(() => { current = false })
    // Preserve row indices and leave huge individual lines readable as plain text.
    const clean = (line: string) => line.length > MAX_LINE_LENGTH ? "" : line.replace(/\r$/, "")
    const chunks = request.groups.map(({ rows, context }) =>
      [...(context ?? []), ...rows.map((row) => row.text)].map(clean).join("\n"),
    )
    void import("@redcode-ai/ui/pierre/source-syntax").then(({ sourceSyntax }) => sourceSyntax(chunks, request.target)).then((colored) => {
      if (!current || !colored) return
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
      setLines(next)
    }).catch(() => {})
  }))
  return lines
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
