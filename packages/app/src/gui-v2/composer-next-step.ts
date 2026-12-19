import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createEffect, createSignal, on, onCleanup, type Accessor } from "solid-js"
import { guiV2Locale } from "./strings"
import type { TurnCheck } from "./turn-verification"

const TTL = 30_000

export type Turn = { id: string }
export type Intent = "verify" | "summarize" | "clarify"
export type Mode = "off" | "rules" | "model"

const copy = {
  zh: {
    accept: "按 Tab 填入草稿",
    rerun: (file: string) => `只重跑刚才失败的测试（${file}）。`,
    retryFailed: "重跑本轮仍未通过的测试。",
    verify: "先补做一项能确认本轮结果的定向验证。",
    summarize: "列一下这轮已经确认的结果和仍未确认的地方。",
    clarify: "先问我一个会影响下一步的问题。",
  },
  en: {
    accept: "Press Tab to put this suggestion in the draft",
    rerun: (file: string) => `Rerun only the test that just failed (${file}).`,
    retryFailed: "Rerun the tests that are still failing in this turn.",
    verify: "Run one focused check to verify the result of this turn.",
    summarize: "List what this turn confirmed and what remains unverified.",
    clarify: "Ask me one question that would change the next step.",
  },
}[guiV2Locale]
export const acceptHint = copy.accept

export function failureSuggestion(checks: readonly TurnCheck[]) {
  // A later green result clears only that same runner, command and working directory.
  const latest = new Map<string, TurnCheck>()
  for (const check of checks) {
    if (check.runner === "webqa" || !check.command || check.command.length >= 500 || (check.workdir?.length ?? 0) >= 500)
      return
    latest.set(JSON.stringify([check.runner, check.workdir ?? ".", check.command]), check)
  }
  const runs = [...latest.values()]
  if (runs.some((check) => check.partial || check.status === "unknown")) return
  const failed = runs.filter((check) => check.status === "failed")
  if (failed.length > 1) return copy.retryFailed
  const last = failed[0]
  const failure = last?.failures[0]
  const file = failure?.path
  if (
    !last ||
    last.counts.failed !== 1 ||
    last.failures.length !== 1 ||
    !file ||
    !/^[\p{L}\p{N}_./ -]{1,120}$/u.test(file) ||
    file.split("/").some((part) => part === "..")
  )
    return
  // Avoid importing test output, names, arguments or Shell snippets into a draft.
  return copy.rerun(file + (failure.line ? `:${failure.line}` : ""))
}

const preferences = new WeakMap<OpencodeClient, { until: number; request: Promise<Mode> }>()
export function setSuggestionMode(client: OpencodeClient, mode: Mode) {
  preferences.set(client, { until: Date.now() + TTL, request: Promise.resolve(mode) })
}

export function suggestionMode(client: OpencodeClient): Promise<Mode> {
  const cached = preferences.get(client)
  if (cached && Date.now() < cached.until) return cached.request
  const request = Promise.resolve()
    .then(async () => {
      const { data } = await client.global.config.get({ throwOnError: true })
      return data.composer_suggestions?.mode ?? "rules"
    })
    .catch(() => "off" as const)
  preferences.set(client, { until: Date.now() + TTL, request })
  return request
}

export function createComposerNextStep(input: {
  /** undefined: the current chunk isn't the authoritative tail; null: tail, but no complete turn. */
  tail: Accessor<Turn | null | undefined>
  available: Accessor<boolean>
  mode: () => Promise<Mode>
  rule: () => string | undefined
  model: (turnID: string, signal: AbortSignal) => Promise<Intent | undefined>
}) {
  const [trigger, setTrigger] = createSignal<Turn & { expiresAt: number }>()
  const [text, setText] = createSignal<string>()
  let initialized = false
  let seen: string | undefined
  let attempted: string | undefined
  let active: AbortController | undefined

  function dismiss() {
    active?.abort()
    if (trigger()) attempted = trigger()!.id
    setText(undefined)
  }

  createEffect(
    on(input.tail, (turn) => {
      if (turn === undefined) {
        initialized = false
        dismiss()
        setTrigger(undefined)
        return
      }
      if (!initialized) {
        initialized = true
        seen = turn?.id
        return
      }
      if (turn?.id === seen && turn !== null) return
      dismiss()
      setTrigger(turn ? { ...turn, expiresAt: Date.now() + TTL } : undefined)
      if (turn) seen = turn.id
    }),
  )

  createEffect(
    on([trigger, input.available], ([turn, available]) => {
      if (!turn || !available || attempted === turn.id || turn.expiresAt <= Date.now()) return
      attempted = turn.id
      const run = new AbortController()
      active = run
      const timer = setTimeout(() => {
        run.abort()
        setText(undefined)
      }, TTL)
      onCleanup(() => {
        clearTimeout(timer)
        run.abort()
        if (active === run) active = undefined
        setText(undefined)
      })
      void (async () => {
        const mode = await input.mode()
        if (run.signal.aborted || mode === "off") return
        let suggestion = input.rule()
        if (!suggestion && mode === "model") {
          const intent = await input.model(turn.id, AbortSignal.any([run.signal, AbortSignal.timeout(3000)]))
          if (intent) suggestion = copy[intent]
        }
        if (!run.signal.aborted && input.available() && suggestion) setText(suggestion)
      })().catch(() => undefined)
    }),
  )
  return { text, dismiss }
}
