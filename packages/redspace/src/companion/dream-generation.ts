// 261203 Red One bounded, isolated dream per claim. Input is only the exact real exchange that the
// ledger already accepted: the user's own visible text plus the direct completed answer. No memory
// files, no imported history, no other sessions, no tools. One provider request is issued with its
// SDK retries disabled and without the session continuation wrapper, so a `length` finish cannot turn
// into a second paid call. The story is committed through the companion archive, re-checking the claim
// under that writer's lock, so a new message or a settings change wins over a late dream.
// Decisions: docs/notes/proposed/architecture/2026-11-19-companion-heartbeat-dreams.md
import { AppRuntime } from "@/effect/app-runtime"
import { InstanceRef } from "@/effect/instance-ref"
import { InstanceStore } from "@/project/instance-store"
import { Permission } from "@/permission"
import { Provider } from "@/provider/provider"
import { ModelID, ProviderID } from "@/provider/schema"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"
import type { MessageV2 } from "@/session/message-v2"
import { generateText } from "ai"
import { Effect } from "effect"
import * as Log from "@redcode-ai/core/util/log"
import { Companion } from "./companion"
import { isDreamCurrent, type DreamClaim, type DreamResult } from "./dream-state"

const log = Log.create({ service: "companion.dream" })

export const MAX_SOURCE_BYTES = 3072
const MAX_PERSONA_BYTES = 300
const MAX_STORY_BYTES = 4096
const MAX_OUTPUT_TOKENS = 384
const TIMEOUT_MS = 90_000
// Conservative envelope for price checks: the bounded source plus the short instruction.
const MAX_INPUT_TOKENS = 4096
const BUDGET_USD = 0.1
const BUDGET_CNY = 0.7

const SYSTEM = `You write one short first-person dream for a companion character.
This is fiction, not a report: weave the supplied recent exchange into dreamlike images without claiming any new real event, appointment, promise, or recovered memory, and without inventing facts about the user. Never quote credentials, addresses, or other identifiers. Match the language of the supplied exchange. 200-500 Chinese characters or roughly 150-300 words. No title, no lists, no code fences, no preamble: output only the dream text.`

export type DreamOutcome = { result: DreamResult; usage?: { input: number; output: number } }

type Prepared =
  | {
      kind: "ready"
      language: Effect.Success<ReturnType<Provider.Interface["getLanguage"]>>
      source: string
    }
  | { kind: "unavailable" }

function visible(message: MessageV2.WithParts) {
  return message.parts
    .flatMap((part) =>
      part.type === "text" && !part.synthetic && !part.ignored && part.text.trim() ? [part.text.trim()] : [],
    )
    .join("\n")
    .trim()
}

function bound(value: string, bytes: number) {
  if (Buffer.byteLength(value) <= bytes) return value
  return Buffer.from(value).subarray(0, bytes).toString("utf8").replace(/\uFFFD+$/, "")
}

function acceptedUser(message: MessageV2.WithParts) {
  if (message.info.role !== "user") return false
  if (message.info.delivery === "queued" || message.info.delivery === "pending_steer") return false
  return visible(message).length > 0
}

function completedAnswer(message: MessageV2.WithParts, parentID: string) {
  if (message.info.role !== "assistant") return false
  if (message.info.parentID !== parentID) return false
  if (message.info.summary || message.info.error || !message.info.time.completed) return false
  return visible(message).length > 0
}

export function dreamSource(user: string, answer: string | undefined) {
  const lines = [`Recent exchange (verbatim):`, `- user: ${bound(user, 1800)}`]
  if (answer) lines.push(`- companion: ${bound(answer, 900)}`)
  return bound(lines.join("\n"), MAX_SOURCE_BYTES)
}

export function affordable(cost: { input: number; output: number; currency?: string }) {
  const scale = cost.currency === "CNY" ? BUDGET_CNY : BUDGET_USD
  const currency = cost.currency === "CNY" ? "CNY" : "USD"
  if (!Number.isFinite(cost.input) || !Number.isFinite(cost.output)) return undefined
  if (cost.input < 0 || cost.output < 0) return undefined
  const estimate = (MAX_INPUT_TOKENS * cost.input + MAX_OUTPUT_TOKENS * cost.output) / 1_000_000
  return estimate <= scale ? currency : undefined
}

// All reads and model resolution happen against the chat's cached instance, which is never disposed
// here: the desktop may still have that exact conversation open.
async function prepare(claim: DreamClaim): Promise<Prepared> {
  const profile = await Companion.runPromise((companion) =>
    companion.get(claim.id).pipe(Effect.catch(() => Effect.succeed(undefined))),
  )
  if (!profile) return { kind: "unavailable" }

  const ctx = await AppRuntime.runPromise(
    InstanceStore.Service.use((store) =>
      store.load({ directory: profile.directory }).pipe(
        Effect.map((value) => value),
        Effect.catch(() => Effect.succeed(undefined)),
      ),
    ),
  )
  if (!ctx) return { kind: "unavailable" }

  return AppRuntime.runPromise(
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const providers = yield* Provider.Service
      const session = yield* sessions
        .get(SessionID.make(claim.sessionID))
        .pipe(Effect.catchTag("NotFoundError", () => Effect.succeed(undefined)))
      if (!session) return { kind: "unavailable" as const }
      if (session.mode !== "chat" || session.companionID !== claim.id || session.parentID) return { kind: "unavailable" as const }
      if (session.directory !== profile.directory || session.time.archived || session.revert) return { kind: "unavailable" as const }
      const rules = session.permission ?? []
      if (Permission.evaluate("companion_memory", "*", rules).action === "deny") return { kind: "unavailable" as const }

      const messages = yield* sessions.messages({ sessionID: SessionID.make(claim.sessionID), limit: 50 })
      const target = messages.find((message) => message.info.id === claim.messageID)
      if (!target || !acceptedUser(target)) return { kind: "unavailable" as const }
      // A newer real message means the night this claim belonged to is already over.
      const latest = messages.findLast((message) => acceptedUser(message))
      if (latest?.info.id !== claim.messageID) return { kind: "unavailable" as const }

      const answer = messages.find((message) => completedAnswer(message, claim.messageID))
      const source = dreamSource(visible(target), answer ? visible(answer) : undefined)
      const persona = bound(`Companion name: ${profile.name}`, MAX_PERSONA_BYTES)

      const model = yield* providers
        .getModel(ProviderID.make(claim.model.providerID), ModelID.make(claim.model.modelID))
        .pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (!model) return { kind: "unavailable" as const }
      if (!affordable(model.cost)) return { kind: "unavailable" as const }
      const language = yield* providers.getLanguage(model).pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (!language) return { kind: "unavailable" as const }
      return { kind: "ready" as const, language, source: `${persona}\n${source}` }
    }).pipe(Effect.provideService(InstanceRef, ctx)),
  ).catch(() => ({ kind: "unavailable" as const }))
}

export async function runDream(claim: DreamClaim, signal: AbortSignal): Promise<DreamOutcome> {
  if (signal.aborted || !isDreamCurrent(claim)) return { result: "interrupted" }
  const prepared = await prepare(claim)
  if (prepared.kind !== "ready") return { result: "unavailable" }

  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  let text = ""
  let usage: { input: number; output: number } | undefined
  try {
    const result = await generateText({
      model: prepared.language,
      system: SYSTEM,
      prompt: prepared.source,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      temperature: 0.9,
      maxRetries: 0,
      abortSignal: AbortSignal.any([signal, timeout]),
    })
    text = result.text.trim()
    usage = {
      input: result.usage.inputTokens ?? 0,
      output: result.usage.outputTokens ?? 0,
    }
  } catch (error) {
    // Unknown billing after dispatch: never retry. A user message or a settings change aborted it;
    // a timeout is still one dispatched request.
    log.warn("dream generation ended without text", { companionID: claim.id, runID: claim.runID, error: String(error) })
    return { result: signal.aborted ? "interrupted" : "failed" }
  }

  if (signal.aborted || !isDreamCurrent(claim)) return { result: "interrupted", usage }
  if (!text) return { result: "empty", usage }

  const result = await AppRuntime.runPromise(
    Companion.Service.use((companion) =>
      companion
        .appendDream(
          { id: claim.id, runID: claim.runID, text: bound(text, MAX_STORY_BYTES), now: Date.now() },
          () => !signal.aborted && isDreamCurrent(claim),
        )
        .pipe(
          Effect.as("written" as const),
          Effect.catchTag("CompanionConflict", () => Effect.succeed("interrupted" as const)),
          Effect.catch(() => Effect.succeed("failed" as const)),
        ),
    ),
  )
  return { result, usage }
}



