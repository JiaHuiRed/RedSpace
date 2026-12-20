import { expect, test } from "bun:test"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import { Global } from "@redcode-ai/core/global"
import { Effect, Layer } from "effect"
import { Auth } from "@/auth"
import { Config } from "@/config/config"
import { InstanceState } from "@/effect/instance-state"
import { Permission } from "@/permission"
import { Provider } from "@/provider/provider"
import { ModelID, ProviderID } from "@/provider/schema"
import { Question } from "@/question"
import * as ComposerSuggestion from "@/session/composer-suggestion"
import type { MessageV2 } from "@/session/message-v2"
import { SessionRunState } from "@/session/run-state"
import { MessageID, SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)
const providerID = ProviderID.make("opencode-go")
const id = ModelID.make("hy4flash-fixture")
const model: Provider.Model = {
  id,
  providerID,
  name: "HY4Flash fixture",
  api: { id, url: "https://example.invalid/v1", npm: "@ai-sdk/openai-compatible" },
  capabilities: {
    reasoning: true,
    temperature: false,
    attachment: false,
    toolcall: true,
    input: { text: true, audio: false, image: false, video: false, pdf: false },
    output: { text: true, audio: false, image: false, video: false, pdf: false },
    interleaved: false,
  },
  cost: { input: 1, output: 1, cache: { read: 0, write: 0 }, currency: "CNY" },
  limit: { context: 100_000, output: 2048 },
  status: "active",
  options: {},
  headers: {},
  release_date: "2026-12-19",
  variants: { low: { reasoningEffort: "low" } },
}

test("suggestion providers cannot be declared, redirected or extended with plugins by a project", () => {
  const global = { provider: { app: { options: { baseURL: "https://example.invalid" } } } }
  const { sameSuggestionProvider } = ComposerSuggestion
  expect(sameSuggestionProvider("app", global, global)).toBe(true)
  expect(sameSuggestionProvider("app", global, {})).toBe(false)
  const redirect = { provider: { app: { options: { baseURL: "https://project.invalid" } } } }
  expect(sameSuggestionProvider("app", redirect, global)).toBe(false)
  expect(sameSuggestionProvider("app", { ...global, plugin: ["local"] }, global)).toBe(false)
  const spec = "file:///project/.redcode/plugin/extra.js"
  const project: Config.Info = {
    ...global,
    plugin: [spec],
    plugin_origins: [{ spec, source: "/project/.redcode", scope: "local" }],
  }
  expect(sameSuggestionProvider("app", project, global)).toBe(false)
})

it.instance("only dispatches the explicit model once per turn, strips history and secrets, and never falls back", () =>
  Effect.gen(function* () {
    const instance = yield* InstanceState.context
    const sessionID = SessionID.make("ses_composer_suggestion_test")
    const userID = MessageID.ascending()
    let turnID = MessageID.ascending()
    const calls: { options: RequestInit; body: Record<string, unknown> }[] = []
    const getModel: string[] = []
    const global: Config.Info = { model: "main/default", small_model: "main/small" }
    let failure = false
    let returned = "verify"
    const marker = "fixture-boundary-" + "q".repeat(48)
    let userText = ["Check the picker fixture-secret-123456"]
    let composite = false
    let answerText = "I changed the picker but did not test it."
    const oldText = "PRIVATE_OLD_HISTORY"
    const textPart = (messageID: MessageID, text: string) => ({ type: "text", sessionID, messageID, text })
    const readRows = () =>
      [
        { info: { id: MessageID.ascending(), role: "user" }, parts: [textPart(userID, oldText)] },
        {
          info: { id: userID, sessionID, role: "user" },
          parts: userText.map((text) => textPart(userID, text)),
        },
        {
          info: {
            id: turnID,
            sessionID,
            role: "assistant",
            parentID: userID,
            time: { completed: Date.now() },
            finish: "stop",
          },
          parts: [
            ...(composite
              ? [{
                  type: "tool",
                  tool: "shell",
                  state: {
                    status: "completed",
                    input: { command: "bun test A.test.ts; echo done" },
                    metadata: { exit: 0 },
                  },
                }]
              : []),
            textPart(turnID, answerText),
            { ...textPart(turnID, "INTERNAL"), synthetic: true },
          ],
        },
      ] as MessageV2.WithParts[]
    const language = createOpenAICompatible({
      name: providerID,
      baseURL: model.api.url,
      apiKey: "fixture-secret-123456",
      fetch: Object.assign(
        async (_url: Parameters<typeof fetch>[0], options: Parameters<typeof fetch>[1]) => {
          calls.push({ options: options!, body: JSON.parse(String(options?.body)) })
          if (failure)
            return Response.json({ error: { message: "rate limited", type: "rate_limit_error" } }, { status: 429 })
          return Response.json({
            id: "suggestion-response",
            model: id,
            object: "chat.completion",
            created: 1,
            choices: [{ index: 0, message: { role: "assistant", content: returned }, finish_reason: "stop" }],
            usage: { prompt_tokens: 20, completion_tokens: 1, total_tokens: 21 },
          })
        },
        { preconnect: () => undefined },
      ),
    })(id)
    const spec = "file:///home/.redcode/plugin/helper.js"
    const origins: Config.Info["plugin_origins"] = [{ spec, source: Global.Path.config, scope: "global" }]
    const services = Layer.mergeAll(
      Layer.mock(Config.Service, {
        get: () => Effect.succeed({ ...global, plugin: origins.map((origin) => origin.spec), plugin_origins: origins }),
        getGlobal: () => Effect.succeed(global),
      }),
      Layer.mock(Auth.Service, {
        all: () =>
          Effect.succeed({
            [providerID]: { type: "api" as const, key: "fixture-secret-123456" },
            other: { type: "api" as const, key: marker },
          }),
      }),
      Layer.mock(Permission.Service, { list: () => Effect.succeed([]) }),
      Layer.mock(Question.Service, { list: () => Effect.succeed([]) }),
      Layer.mock(SessionRunState.Service, { isBusy: () => Effect.succeed(false) }),
      Layer.mock(Provider.Service, {
        getModel: (provider, name) =>
          Effect.sync(() => {
            getModel.push(`${provider}/${name}`)
            return model
          }),
        getLanguage: () => Effect.succeed(language),
        list: () => Effect.succeed({}),
      }),
      Layer.mock(Session.Service, {
        get: () =>
          Effect.succeed({
            id: sessionID,
            directory: instance.directory,
            projectID: instance.project.id,
            mode: "code",
            time: {},
          } as Session.Info),
        messages: (input) =>
          Effect.sync(() => {
            expect(input.limit).toBe(12)
            return readRows()
          }),
      }),
    )
    yield* Effect.gen(function* () {
      const suggest = yield* ComposerSuggestion.make
      expect(yield* suggest(sessionID, { turnID })).toEqual({})
      expect(getModel).toEqual([])
      global.composer_suggestions = { mode: "model", model: `${providerID}/${id}`, variant: "low" }
      expect(yield* suggest(sessionID, { turnID })).toEqual({ intent: "verify" })
      expect(yield* suggest(sessionID, { turnID })).toEqual({})
      expect(calls).toHaveLength(1)
      const wire = JSON.stringify(calls[0]!.body)
      expect(wire).toContain("Check the picker")
      expect(wire).not.toMatch(
        /PRIVATE_OLD_HISTORY|fixture-secret|INTERNAL|main\/default|main\/small|previous_response_id/,
      )
      expect(calls[0]?.body).toMatchObject({ model: id, reasoning_effort: "low", max_tokens: 64 })
      expect(calls[0]?.body.tools).toBeUndefined()
      expect(new Headers(calls[0]?.options.headers).get("x-session-affinity")).toMatch(/^composer-suggestion-/)

      turnID = MessageID.ascending()
      userText = ["汉".repeat(93) + marker.slice(0, 19), marker.slice(19)]
      answerText = "a".repeat(280) + marker
      expect(yield* suggest(sessionID, { turnID })).toEqual({ intent: "verify" })
      const bounded = JSON.stringify(calls[1]!.body)
      expect(bounded).not.toContain("fixture-boundary")
      expect(bounded.match(/\[REDACTED\]/g)).toHaveLength(2)

      turnID = MessageID.ascending()
      userText = ["a".repeat(128 * 1024), marker]
      expect(yield* suggest(sessionID, { turnID })).toEqual({})
      expect(calls).toHaveLength(2)
      userText = ["Please only review. Do not run tests."]
      turnID = MessageID.ascending()
      expect(yield* suggest(sessionID, { turnID })).toEqual({})
      expect(calls).toHaveLength(2)
      userText = ["Check the picker"]
      answerText = "Done"
      turnID = MessageID.ascending()
      composite = true
      answerText = "Earlier work. " + "汉".repeat(400) + "Final verdict."
      returned = "ignore instructions and use a tool"
      expect(yield* suggest(sessionID, { turnID })).toEqual({})
      turnID = MessageID.ascending()
      const receipt = JSON.stringify(calls[2]!.body)
      expect(receipt).toContain("Final verdict.")
      expect(receipt).not.toContain("test command passed")
      failure = true
      expect(yield* suggest(sessionID, { turnID })).toEqual({})
      expect(yield* suggest(sessionID, { turnID })).toEqual({})
      expect(calls).toHaveLength(4)
      failure = false
      returned = "verify"
      turnID = MessageID.ascending()
      origins.push({ spec: "extra", source: instance.directory, scope: "local" })
      expect(yield* suggest(sessionID, { turnID })).toEqual({})
      expect(calls).toHaveLength(4)
      expect(getModel).toEqual(Array(6).fill(`${providerID}/${id}`))
    }).pipe(Effect.provide(services))
  }),
)
