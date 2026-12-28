import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { expect } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { ModelID, ProviderID } from "@/provider/schema"
import { SessionPrompt } from "@/session/prompt"
import { Session } from "@/session/session"
import { provideInstance, provideTmpdirInstance, reloadTestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(SessionPrompt.defaultLayer, Session.defaultLayer, CrossSpawnSpawner.defaultLayer))
const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      contents: Schema.Array(
        Schema.Struct({
          role: Schema.String,
          parts: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
        }),
      ),
    }),
  ),
)

it.live("Gemini replays a parallel batch's signature only on its original call and model after reload", () =>
  Effect.gen(function* () {
    const signature = "c2lnbmVkLWJhdGNo"
    const calls = ["a.txt", "b.txt"].map((filePath) => ({ name: "read", args: { filePath } }))
    const requests: { path: string; body: string }[] = []
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        requests.push({ path: new URL(request.url).pathname, body: await request.text() })
        const parts =
          requests.length === 1
            ? [{ functionCall: calls[0], thoughtSignature: signature }, { functionCall: calls[1] }]
            : [{ text: "Done." }]
        const chunk = { candidates: [{ index: 0, content: { role: "model", parts }, finishReason: "STOP" }] }
        return new Response(`data: ${JSON.stringify(chunk)}\n\n`, { headers: { "Content-Type": "text/event-stream" } })
      },
    })
    yield* Effect.addFinalizer(() => Effect.promise(() => server.stop(true)))
    yield* provideTmpdirInstance(
      (directory) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => Bun.write(`${directory}/a.txt`, "alpha"))
          yield* Effect.promise(() => Bun.write(`${directory}/b.txt`, "beta"))
          const sessions = yield* Session.Service
          const prompt = yield* SessionPrompt.Service
          const session = yield* sessions.create({ title: "Signature replay" })
          const send = (id: string) =>
            prompt.prompt({
              agent: "build",
              sessionID: session.id,
              model: { providerID: ProviderID.google, modelID: ModelID.make(id) },
              parts: [{ type: "text", text: "Read both files." }],
            })
          const original = "gemini-3-flash-preview"
          const other = "gemini-3.1-pro-preview"
          yield* send(original)
          expect(requests).toHaveLength(2)
          yield* Effect.promise(() => reloadTestInstance({ directory }))
          yield* Effect.gen(function* () {
            const history = yield* sessions.messages({ sessionID: session.id })
            const tools = history.flatMap((msg) => msg.parts.filter((part) => part.type === "tool"))
            expect(tools.map((part) => part.state.status)).toEqual(["completed", "completed"])
            expect(tools.map((part) => part.metadata?.google?.thoughtSignature)).toEqual([signature, undefined])
            yield* send(original)
            yield* send(other)
          }).pipe(provideInstance(directory))

          expect(requests.map((req) => req.path)).toEqual(
            [original, original, original, other].map((id) => `/v1beta/models/${id}:streamGenerateContent`),
          )
          for (const req of requests.slice(1)) {
            const switched = req === requests.at(-1)
            const batch = decode(req.body).contents.find((content) => content.role === "model")
            expect(batch?.parts.map((part) => part.functionCall)).toMatchObject(calls)
            // Gemini 3's SDK substitutes a public sentinel for unsigned history on a model switch.
            const skip = "skip_thought_signature_validator"
            expect(batch?.parts.map((part) => part.thoughtSignature)).toEqual(
              switched ? [skip, skip] : [signature, undefined],
            )
            expect(req.body.split(signature)).toHaveLength(switched ? 1 : 2)
          }
        }),
      {
        config: {
          enabled_providers: ["google"],
          provider: { google: { options: { apiKey: "test-google-key", baseURL: `${server.url.origin}/v1beta` } } },
        },
      },
    )
  }),
)
