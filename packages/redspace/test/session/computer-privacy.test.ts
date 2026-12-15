import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import type { ComputerRecord } from "@redcode-ai/core/computer-use"
import { expect, test } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect, Layer, Stream } from "effect"
import { Bus } from "@/bus"
import { bindAccess } from "@/computer-use/tools"
import { OperationError } from "@/computer-use/verification"
import { ModelID, ProviderID } from "@/provider/schema"
import { content } from "@/session/context-compaction"
import { LLMAISDK } from "@/session/llm/ai-sdk"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { SessionPrompt } from "@/session/prompt"
import { PromptPin } from "@/session/prompt-pin"
import { Session } from "@/session/session"
import { PartTable } from "@/session/session.sql"
import { Database } from "@/storage/db"
import { EventTable } from "@/sync/event.sql"
import { provideTmpdirServer } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { TestLLMServer } from "../lib/llm-server"

const it = testEffect(
  Layer.mergeAll(
    SessionPrompt.defaultLayer,
    Session.defaultLayer,
    Bus.layer,
    TestLLMServer.layer,
    CrossSpawnSpawner.defaultLayer,
  ),
)
const text = "机密-value-93375"
const observationID = crypto.randomUUID()
const input = { observationID, text, purpose: `Enter ${text}` }
const visible = { observationID, textLength: text.length }
const record: ComputerRecord = {
  version: 1,
  mode: "redmind",
  action: "type",
  beforeID: observationID,
  outcome: "verified",
  approval: "approved",
  textLength: text.length,
  elapsedMs: 30,
  samples: 2,
  bytes: 100,
}

test("malformed typing JSON never appears in a repair diagnostic", async () => {
  const id = "call_truncated_typing"
  const reason = `Invalid input: ${JSON.stringify(input)}`
  LLMAISDK.noteUnparsedToolCall(id, "computer_type", reason)
  const events = await Effect.runPromise(
    LLMAISDK.toLLMEvents(LLMAISDK.adapterState(), {
      type: "tool-error",
      toolName: LLMAISDK.INVALID_TOOL_CALL,
      toolCallId: id,
      input: {},
      error: new Error(reason),
    }),
  )
  expect(events[0]).toMatchObject({ name: "computer_type", message: expect.stringContaining("Do not repeat") })
  expect(JSON.stringify(events)).not.toContain(text)
  expect(LLMAISDK.unparsedToolCallMessage("computer_type", reason)).not.toContain(text)
})

test("pending previews and legacy typing state are masked without changing unrelated tools", () => {
  const part: MessageV2.ToolPart = {
    id: PartID.ascending(),
    messageID: MessageID.ascending(),
    sessionID: SessionID.descending(),
    type: "tool",
    tool: "Computer_Type",
    callID: "call-private",
    metadata: { provider: { args: input } },
    state: { status: "pending", input: { ...input, observationID: text }, raw: JSON.stringify(input) },
  }
  const pending = MessageV2.toStoredPart(part)
  expect(pending).toMatchObject({ state: { input: { textLength: text.length }, raw: "" } })
  expect(JSON.stringify(pending)).not.toContain(text)
  expect(MessageV2.fromStoredPart(pending)).toEqual(pending)
  const legacy: MessageV2.ToolPart = {
    ...part,
    tool: "computer_type",
    state: {
      status: "completed",
      input,
      title: text,
      metadata: { repeatReminder: text },
      time: { start: 1, end: 2 },
      output: `Observed.\n\n[System notice] Repeated tool call detected:\n- arguments: ${JSON.stringify(input)}`,
    },
  }
  const completed = MessageV2.fromStoredPart(legacy)
  expect(completed).toMatchObject({ state: { output: "Observed.", input: visible } })
  expect(JSON.stringify(completed)).not.toContain(text)
  const control = { ...part, tool: "write" }
  expect(MessageV2.toStoredPart(control)).toBe(control)
  expect(MessageV2.fromStoredPart(control)).toBe(control)
})

it.live("typing executes with real arguments but streams, saves and replays only the length and observation ID", () =>
  provideTmpdirServer(
    ({ llm }) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const prompt = yield* SessionPrompt.Service
        const chat = yield* sessions.create({ title: "Typing privacy" })
        const bus = yield* Bus.Service
        const stream = yield* bus.subscribeAll()
        const events: string[] = []
        yield* Stream.runForEach(stream, (event) =>
          Effect.sync(() => {
            events.push(JSON.stringify(event))
          }),
        ).pipe(Effect.forkScoped)
        const received: unknown[] = []
        const unbind = bindAccess(
          (sessionID) =>
            sessionID === chat.id
              ? {
                  mode: "redmind",
                  valid: () => true,
                  run: async (_, request) => {
                    received.push(request)
                    if (received.length === 2)
                      throw new OperationError(`Failed to type ${text}`, { ...record, outcome: "cancelled" })
                    return { output: "Requested edit observed.", record }
                  },
                }
              : undefined,
          () => "redmind",
        )
        yield* Effect.addFinalizer(() => Effect.sync(unbind))
        yield* llm.tool("computer_type", input)
        yield* llm.tool("computer_type", input)
        yield* llm.tool("computer_type", { ...input, text: [text] })
        yield* llm.text("Done.")
        yield* prompt.prompt({
          agent: "build",
          sessionID: chat.id,
          model: { providerID: ProviderID.make("test"), modelID: ModelID.make("vision") },
          parts: [{ type: "text", text: "Edit the test window." }],
        })
        expect(received).toEqual([
          { kind: "type", ...input },
          { kind: "type", ...input },
        ])
        const history = yield* sessions.messages({ sessionID: chat.id })
        const tools = history.flatMap((message) => message.parts.filter((part) => part.type === "tool"))
        expect(tools.map((part) => part.state.status)).toEqual(["completed", "error", "error"])
        expect(tools[0]?.state).toMatchObject({ input: visible, metadata: { computer: record } })
        expect(tools[1]?.state).toMatchObject({
          input: visible,
          error: expect.stringContaining("Do not repeat"),
          metadata: { computer: { outcome: "cancelled" }, failureGuard: { count: 1 } },
        })
        const saved = Database.use((db) => [
          ...db.select().from(PartTable).where(eq(PartTable.session_id, chat.id)).all(),
          ...db.select().from(EventTable).where(eq(EventTable.aggregate_id, chat.id)).all(),
        ])
        const requests = yield* llm.inputs
        expect(JSON.stringify(requests.at(-1))).toContain("textLength")
        expect(events.some((event) => event.includes("computer_type"))).toBe(true)
        expect(events.some((event) => event.includes('"field":"raw"'))).toBe(false)
        yield* Effect.promise(PromptPin.flush)
        for (const value of [history, saved, events, requests, PromptPin.load(chat.id)]) {
          expect(JSON.stringify(value ?? null)).not.toContain(text)
        }
        const original = tools[0]!
        const legacy: MessageV2.ToolPart = {
          ...original,
          metadata: { provider: { input } },
          state: {
            status: "error",
            input,
            error: `Invalid arguments ${text}`,
            time: { start: 1, end: 2 },
            metadata: { interrupted: true, output: text },
          },
        }
        expect(MessageV2.fromStoredPart(legacy)).toMatchObject({ state: { input: visible } })
        expect(JSON.stringify(MessageV2.fromStoredPart(legacy))).not.toContain(text)
        expect(content({ info: history[0]!.info, parts: [legacy] })).not.toContain(text)
        expect(legacy.state.input).toEqual(input)
      }),
    {
      config: (url) => ({
        provider: {
          test: {
            npm: "@ai-sdk/openai-compatible",
            options: { apiKey: "test-key", baseURL: url },
            models: {
              vision: {
                id: "vision",
                name: "Vision",
                attachment: true,
                tool_call: true,
                modalities: { input: ["text", "image"], output: ["text"] },
                limit: { context: 100000, output: 10000 },
              },
            },
          },
        },
      }),
    },
  ),
)
