import { LLMEvent, Usage } from "@redcode-ai/llm"
import { expect, test } from "bun:test"
import { Effect, Layer, Schema, Stream } from "effect"
import { LLM } from "../../src/session/llm"
import { MessageV2 } from "../../src/session/message-v2"
import { linkOutput } from "../../src/session/step-timing"
import * as Log from "@redcode-ai/core/util/log"
import { TestInstance } from "../fixture/fixture"
import { awaitWithTimeout, testEffect } from "../lib/effect"
import { providerCfg } from "../fixture/session"
import { processorLayer, processorTurn } from "../fixture/processor"

void Log.init({ print: false })

const cfg = providerCfg()

// 261126 Red The processor must persist the request id atomically with the
// booked cost/tokens; feed it through the same LLM.Service seam it consumes.
const it = (events: ReadonlyArray<LLMEvent>) =>
  testEffect(
    processorLayer.pipe(Layer.provide(Layer.mock(LLM.Service, { stream: () => Stream.fromIterable(events) }))),
  )

const usage = new Usage({ inputTokens: 10, outputTokens: 2 })

const booked = (requestID?: string): LLMEvent[] => [
  LLMEvent.stepStart({ index: 0 }),
  LLMEvent.textStart({ id: "text-0" }),
  LLMEvent.textDelta({ id: "text-0", text: "ok" }),
  LLMEvent.textEnd({ id: "text-0" }),
  LLMEvent.stepFinish({ index: 0, reason: "stop", usage, requestID }),
  LLMEvent.finish({ reason: "stop", usage }),
]

const run = () =>
  Effect.gen(function* () {
    const directory = (yield* TestInstance).directory
    const { msg, handle, input } = yield* processorTurn(directory, "hi")
    yield* awaitWithTimeout(handle.process(input), "processor did not finish", "10 seconds")
    return MessageV2.parts(msg.id).find((part) => part.type === "step-finish")
  })

it(booked("req-native-1")).instance(
  "persists the request id atomically with the booked cost and tokens",
  Effect.gen(function* () {
    const part = yield* run()
    expect(part).toMatchObject({
      type: "step-finish",
      requestID: "req-native-1",
      tokens: { input: 10, output: 2 },
    })
    if (part?.type === "step-finish") expect(typeof part.cost).toBe("number")
  }),
  { config: cfg },
)

it(booked()).instance(
  "leaves old or unlinked bills without a request id",
  Effect.gen(function* () {
    const part = yield* run()
    expect(part).toMatchObject({ type: "step-finish", tokens: { input: 10, output: 2 } })
    if (part?.type === "step-finish") expect("requestID" in part).toBe(false)
  }),
  { config: cfg },
)

for (const missing of [undefined, 0, 1]) {
  const events = [0, 1].flatMap((index) => {
    const finish = LLMEvent.stepFinish({ index, reason: "stop", usage, requestID: `req-${index}` })
    if (index !== missing) linkOutput(finish, { firstOutput: 1000 + index * 5000, generationMs: 100 + index * 200 })
    return [LLMEvent.stepStart({ index }), finish]
  })
  it([...events, LLMEvent.finish({ reason: "stop", usage })]).instance(
    `continuations use only complete generation windows (missing: ${missing ?? "none"})`,
    Effect.gen(function* () {
      const { msg, handle, input } = yield* processorTurn((yield* TestInstance).directory, "hi")
      yield* awaitWithTimeout(handle.process(input), "processor did not finish", "10 seconds")
      expect(msg.tokens.output).toBe(4)
      expect(msg.time.firstOutput).toBe(missing === 0 ? undefined : 1000)
      expect(msg.time.generationMs).toBe(missing === undefined ? 400 : undefined)
    }),
    { config: cfg },
  )
}

test("decodes legacy step-finish rows that predate the request id", () => {
  const decoded = Schema.decodeUnknownSync(MessageV2.StepFinishPart)({
    id: "prt_legacy",
    messageID: "msg_legacy",
    sessionID: "ses_legacy",
    type: "step-finish",
    reason: "stop",
    cost: 0.01,
    tokens: { total: 12, input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
  })
  expect(decoded.requestID).toBeUndefined()
  expect(decoded.cost).toBe(0.01)
})

test("bounds the persisted request id at the schema contract", () => {
  const part = (requestID: string) => ({
    id: "prt_bounded",
    messageID: "msg_bounded",
    sessionID: "ses_bounded",
    type: "step-finish",
    reason: "stop",
    cost: 0,
    tokens: { total: 1, input: 1, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    requestID,
  })

  // The only producer is RequestEvidence.withRequest (crypto.randomUUID(), 36 chars).
  expect(Schema.decodeUnknownSync(MessageV2.StepFinishPart)(part(crypto.randomUUID())).requestID).toHaveLength(36)
  // The persistence contract owns an explicit cap, not an unbounded string.
  expect(Schema.decodeUnknownSync(MessageV2.StepFinishPart)(part("x".repeat(64))).requestID).toHaveLength(64)
  expect(() => Schema.decodeUnknownSync(MessageV2.StepFinishPart)(part("x".repeat(65)))).toThrow()
})
