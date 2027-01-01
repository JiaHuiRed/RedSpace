import { expect, test } from "bun:test"
import path from "node:path"
import { Effect, Layer, Schema, Stream } from "effect"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { Auth } from "@/auth"
import { Companion } from "@/companion/companion"
import { withProfileField } from "@/companion/profile"
import { Config } from "@/config/config"
import { WorkspaceID } from "@/control-plane/schema"
import { WorkspaceRef } from "@/effect/instance-ref"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Provider } from "@/provider/provider"
import { ModelID, ProviderID } from "@/provider/schema"
import { PromptCaches } from "@/session/prompt-caches"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { SideChat } from "@/session/side-chat"
import { GroupChat } from "@/session/group-chat"
import { SessionStatus } from "@/session/status"
import { Soul } from "@/soul"
import { seedCompanion } from "../fixture/companion"
import { provideInstance, provideTmpdirInstance, provideTmpdirServer } from "../fixture/fixture"
import { awaitWithTimeout, testEffect } from "../lib/effect"
import { raw, reply, TestLLMServer } from "../lib/llm-server"

const it = testEffect(
  Layer.mergeAll(
    Auth.defaultLayer,
    Companion.defaultLayer,
    Config.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
    Provider.defaultLayer,
    RuntimeFlags.defaultLayer,
    Session.defaultLayer,
    SessionStatus.defaultLayer,
    Soul.defaultLayer,
    TestLLMServer.layer,
  ),
)

const model = { providerID: ProviderID.make("test"), modelID: ModelID.make("side-model") }
const input: SideChat.Input = { mode: "code", model, question: "What are the tradeoffs?" }

function config(baseURL: string) {
  return {
    enabled_providers: ["test"],
    provider: {
      test: {
        name: "Test", env: [], npm: "@ai-sdk/openai-compatible", options: { baseURL, apiKey: "test-key" },
        models: {
          "group-vision": {
            name: "Group vision",
            modalities: { input: ["text", "image"], output: ["text"] },
            limit: { context: 100_000, output: 10_000 },
          },
          "side-model": {
            name: "Side",
            variants: { high: { reasoningEffort: "high", tools: ["unsafe"], previous_response_id: "leak" } },
            limit: { context: 100_000, output: 10_000 },
            options: { tools: [{ name: "unexpected-tool" }], previous_response_id: "old-conversation" },
          },
        },
      },
    },
  } satisfies Config.Info
}

const ask = Effect.fnUntraced(function* (id: SessionID, payload: SideChat.Input = input, signal?: AbortSignal) {
  const stream = yield* SideChat.make
  return yield* Stream.runCollect(yield* stream(id, payload, signal))
})

test("bounds every client-controlled text field in UTF-16 code units", () => {
  const valid = Schema.is(SideChat.Input)
  const pair = { question: "q", answer: "a" }
  expect(valid({ ...input, question: "😸".repeat(2_000), history: Array(8).fill(pair) })).toBeTrue()
  for (const fields of [
    { question: "  " },
    { question: "😸".repeat(2_001) },
    { context: "c".repeat(12_001) },
    { selection: "s".repeat(4_001) },
    { history: Array(9).fill(pair) },
    { history: [{ ...pair, question: "q".repeat(4_001) }] },
    { history: [{ ...pair, answer: "a".repeat(16_001) }] },
    { companionID: "../outside" },
  ])
    expect(valid({ ...input, ...fields })).toBeFalse()
})

const screenshot = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=="

it.live("group traffic grows a separate provider prefix for each voice without touching primary sessions", () =>
  provideTmpdirServer(({ dir, llm }) => Effect.gen(function* () {
    const a = yield* seedCompanion({ id: "autumn", soul: "Voice A", files: {
      "MEMORY.md": "Private memory", "USER.md": withProfileField("Private notes", "preferred-name", "哥哥"),
    } })
    const b = yield* seedCompanion({ id: "fish", soul: "Voice B" })
    const sessions = yield* Session.Service
    const main = yield* sessions.create({ title: "Unrelated" })
    const send = yield* GroupChat.make
    const history = [{ speaker: "human", text: "Shared test-key" }] as const
    const request: GroupChat.Input = {
      model: { ...model, providerID: "openai" }, speakerID: a.id, peerID: b.id, language: "zh", history, pins: [], occasion: "answer",
    }
    expect((yield* send({ ...request, peerID: a.id })).error).toBe("invalid")
    yield* llm.text("Hello [[peer]]")
    yield* llm.text("[[pass]]")
    yield* llm.text("Bye [[end]]")
    expect(yield* send(request)).toEqual({ text: "Hello", next: "peer" })
    expect(yield* send({ ...request, speakerID: b.id, peerID: a.id })).toEqual({ text: "", next: "end" })
    yield* send({ ...request, history: [...history, { speaker: "self", text: "Hello" }], pins: history, occasion: "chat" })
    const [first, other, last] = yield* llm.hits
    expect(first.affinity).toStartWith("group-v1-")
    expect(first.affinity).toBe(last.affinity)
    expect(first.affinity).not.toBe(other.affinity)
    for (const hit of [first, other, last]) expect(hit.body.prompt_cache_key).toBe(hit.affinity)
    const wire = (body: typeof first.body) => {
      const [system, user] = body.input as [{ content: string }, { content: { text: string }[] }]
      return { system: system.content, text: user.content[0].text }
    }
    expect(wire(first.body).system).toBe(wire(last.body).system)
    expect(wire(first.body).system).toContain("Voice A")
    expect(wire(first.body).system).toContain("哥哥")
    expect(wire(other.body).system).toContain("Voice B")
    expect(wire(other.body).system).not.toContain("哥哥")
    expect(wire(last.body).text).toStartWith(wire(first.body).text.split("\n")[0] + "\n")
    expect(wire(last.body).text).toContain("Shared [REDACTED]")
    expect(first.body.tools).toBeUndefined()
    for (const value of ["Private", "Voice B", main.id, "test-key", "old-conversation"])
      expect(JSON.stringify(first.body)).not.toContain(value)
    yield* llm.text("Seen")
    yield* send({ ...request, model: { ...request.model, modelID: "group-vision" }, images: [screenshot] })
    const photo = (yield* llm.hits).at(-1)!
    expect(photo.body.input).toMatchObject([{}, { role: "user", content: [
      { type: "input_text" }, { type: "input_image", image_url: screenshot }, { type: "input_text" },
    ] }])
    expect(yield* sessions.messages({ sessionID: main.id })).toBeEmpty()
    expect(yield* sessions.list()).toHaveLength(1)
  }).pipe(Effect.provideService(Companion.directory, path.join(dir, "companions"))), {
    config: url => ({
      enabled_providers: ["openai"],
      provider: { openai: { ...config(url).provider.test, npm: "@ai-sdk/openai" } },
    }),
  }),
)

it.live("group images follow the last human, never the later peer or the context", () =>
  provideTmpdirServer(({ dir, llm }) => Effect.gen(function* () {
    const a = yield* seedCompanion({ id: "viewer" })
    const b = yield* seedCompanion({ id: "friend" })
    const send = yield* GroupChat.make
    const history = [
      { speaker: "human", text: "test-key" },
      { speaker: "human", text: "[图片]" },
      { speaker: "peer", text: "test-key" },
    ] as const
    const request: GroupChat.Input = {
      model: { ...model, modelID: "group-vision" }, speakerID: a.id, peerID: b.id, history, pins: [], language: "zh", occasion: "answer",
    }
    const prefix = "data:image/png;base64,"
    const image = screenshot
    const png = image.slice(prefix.length)
    const huge = Buffer.from(png, "base64")
    huge.writeUInt32BE(32_000_001, 16)
    // Extend IDAT so each container fits independently but the pair exceeds 8 MiB.
    const bytes = Buffer.from(png, "base64")
    const padded = Buffer.concat([bytes.subarray(0, -16), Buffer.alloc(4 * 1024 * 1024), bytes.subarray(-16)])
    padded.writeUInt32BE(bytes.readUInt32BE(33) + 4 * 1024 * 1024, 33)
    const large = prefix + padded.toString("base64")
    expect(Schema.is(GroupChat.Input)({ ...request, images: Array(5).fill(image) })).toBeFalse()
    expect(Schema.is(GroupChat.Input)({ ...request, images: [large + large] })).toBeFalse()
    for (const images of [
      ["file:///a.png"], ["https://example.org/a.png"], [image + "!!!!"], [image.slice(0, -4)],
      [image.replace("png", "jpeg")], [prefix + huge.toString("base64")], [large, large], Array(5).fill(image),
    ]) expect((yield* send({ ...request, images })).error).toBe("invalid")
    expect((yield* send({ ...request, history: [history[2]], images: [image] })).error).toBe("invalid")
    expect((yield* send({ ...request, model, images: [image] })).error).toBe("vision")
    expect(yield* llm.hits).toBeEmpty()

    yield* llm.text("Plain")
    yield* llm.text("Seen")
    expect((yield* send(request)).text).toBe("Plain")
    expect((yield* send({ ...request, images: [image] })).text).toBe("Seen")
    const [plain, seen] = yield* llm.hits
    const before = '{"speaker":"human","text":"[REDACTED]"}\n{"speaker":"human","text":"[图片]"}\n'
    const after = '{"speaker":"peer","text":"[REDACTED]"}\n{"bookmarks":[],"occasion":"answer"}'
    expect(seen.affinity).toBe(plain.affinity)
    expect(plain.body.messages).toMatchObject([{}, { role: "user", content: before + after }])
    expect(seen.body.messages).toMatchObject([{}, { role: "user", content: [
      { type: "text", text: before },
      { type: "image_url", image_url: { url: image } },
      { type: "text", text: after },
    ] }])
    expect(JSON.stringify(seen.body).split(png)).toHaveLength(2)
  }).pipe(Effect.provideService(Companion.directory, path.join(dir, "companions"))), { config }),
)

it.live("group context stays separate from visible messages and diary writes are idempotent", () =>
  provideTmpdirServer(({ dir, llm }) => Effect.gen(function* () {
    const author = yield* seedCompanion({ id: "author", files: { "MEMORY.md": "topic-alpha topic-beta archive-only" } })
    const other = yield* seedCompanion({ id: "other" })
    const companions = yield* Companion.Service
    yield* companions.update(author.id, { introduction: "active" })
    expect((yield* companions.bootstrap(author.id)).text).toContain("Getting acquainted is active")
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ mode: "chat", companionID: author.id }).pipe(provideInstance(author.directory))
    for (const [text, queued] of [["direct-only", false], ["排队中的消息", true]] as const) {
      const msg = yield* sessions.updateMessage({
        id: MessageID.ascending(), sessionID: session.id, role: "user", agent: "auto",
        delivery: queued ? "queued" : undefined, model, time: { created: Date.now() },
      })
      yield* sessions.updatePart({ id: PartID.ascending(), messageID: msg.id, sessionID: session.id, type: "text", text })
      yield* sessions.updatePart({
        id: PartID.ascending(), messageID: msg.id, sessionID: session.id, type: "text", text: "隐藏上下文", synthetic: true,
      })
    }
    const send = yield* GroupChat.make
    const input = {
      speakerID: author.id, peerID: other.id, profiles: { speaker: author.createdAt, peer: other.createdAt },
      direct: true, model, language: "zh", history: [{ speaker: "human", text: "topic-alpha topic-beta" }], pins: [], occasion: "answer",
    } as const
    const text = "shared-note"
    const message = "public-message"
    yield* llm.text(`${message} [[keep: ${text}]] [[peer]]`)
    yield* llm.text("second-message [[end]] [[memory：second-note]]")
    yield* llm.text("[[keep: discarded-note]] [[pass]]")
    yield* llm.text("Plain reply")
    const first = yield* send(input)
    expect(first).toEqual({ text: message, next: "peer", memory: { text, personal: true } })
    expect((yield* companions.bootstrap(author.id)).text).not.toContain(text)
    const next = yield* send({
      ...input, speakerID: other.id, peerID: author.id, history: [{ speaker: "peer", text: first.text }],
      memories: [{ speaker: "peer", text }],
    })
    expect(next).toEqual({ text: "second-message", next: "end", memory: { text: "second-note", personal: false } })
    expect(yield* send({ ...input, direct: false })).toEqual({ text: "", next: "end" })
    const plain = yield* send({ ...input, history: [{ speaker: "human", text: "Getting acquainted" }] })
    expect(plain).toEqual({ text: "Plain reply", next: "end" })
    const [own, peer, off, onboarding] = (yield* llm.inputs).map(body => JSON.stringify(body.messages))
    expect(onboarding).toContain("direct-only")
    expect(onboarding).not.toContain("Getting acquainted is active")
    expect(own).toContain("direct-only")
    expect(own).toContain("topic-alpha topic-beta archive-only")
    expect(peer).toContain(message)
    expect(peer).toContain(text)
    expect(peer + off).not.toContain("direct-only")
    expect(own + peer + off).not.toMatch(/排队中的消息|隐藏上下文/)
    const revision = yield* companions.contextRevision(author.id)
    const save = { ...input, messageID: "group-message", text }
    expect((yield* GroupChat.remember({ ...save, profiles: { ...save.profiles, speaker: 9 } })).saved).toBeFalse()
    for (let i = 0; i < 2; i++) expect((yield* GroupChat.remember(save)).saved).toBeTrue()
    expect((yield* GroupChat.remember({ ...save, text: "changed" })).saved).toBeFalse()
    expect((yield* companions.bootstrap(author.id)).text.split(text)).toHaveLength(2)
    expect((yield* companions.bootstrap(other.id)).text).not.toContain(text)
    expect((yield* companions.read({ id: author.id, path: "MEMORY.md" })).text).toBe("topic-alpha topic-beta archive-only")
    expect(yield* companions.contextRevision(author.id)).toBe(revision)
    expect(yield* sessions.messages({ sessionID: session.id })).toHaveLength(2)
  }).pipe(Effect.provideService(Companion.directory, path.join(dir, "companions"))), { config }),
)

it.live("Code streams only visible text using the workspace or an explicitly chosen voice, leaving the busy source intact", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const status = yield* SessionStatus.Service
        const souls = yield* Soul.Service
        yield* souls.create({ id: "main", name: "Main", content: "Original pinned voice" })
        yield* souls.create({ id: "other", name: "Other", content: "Alternative Code voice" })
        const source = yield* sessions.create({ soul: "main" })
        yield* souls.update("main", { content: "Edited on disk" })
        yield* Effect.promise(() => Bun.write(path.join(dir, "MEMORY.md"), "Secret project fact"))
        const queued = yield* sessions.updateMessage({
          id: MessageID.ascending(), sessionID: source.id, role: "user", agent: "build",
          delivery: "queued", model, time: { created: Date.now() },
        })
        yield* sessions.updatePart({
          id: PartID.ascending(), messageID: queued.id, sessionID: source.id, type: "text",
          text: "Secret pending instruction",
        })
        yield* status.set(source.id, { type: "busy", phase: "awaiting" })
        const before = yield* sessions.get(source.id)
        const messages = yield* sessions.messages({ sessionID: source.id })
        const busy = yield* status.get(source.id)
        const list = yield* sessions.list()

        yield* llm.push(reply().reason("hidden").text("<thi").text("nk>hidden</think>first").text(" second").stop())
        const history = [
          { question: "old", answer: "removed".repeat(2_000) },
          { question: "recent", answer: "kept".repeat(3_000) },
        ]
        expect(
          yield* ask(source.id, { ...input, context: "Visible excerpt", selection: "Selected test-key", history }),
        ).toEqual([{ type: "delta", text: "first" }, { type: "delta", text: " second" }, { type: "done" }])
        yield* llm.text("second perspective")
        yield* ask(source.id, { ...input, soul: "other", model: { ...model, variant: "high" } })
        const [bound, other] = yield* llm.inputs
        expect(bound).toMatchObject({ stream: true, model: model.modelID, max_tokens: 8192 })
        expect(bound.tools).toBeUndefined()
        expect(bound.previous_response_id).toBeUndefined()
        expect(bound.messages).toEqual([
          { role: "system", content: expect.stringContaining("text-only side chat") },
          { role: "user", content: expect.stringContaining("Visible excerpt") },
          { role: "user", content: expect.stringContaining("Selected [REDACTED]") },
          { role: "user", content: "recent" },
          { role: "assistant", content: history[1].answer },
          { role: "user", content: input.question },
        ])
        expect(other.reasoning_effort).toBe("high")
        expect(other.tools).toBeUndefined()
        expect(other.previous_response_id).toBeUndefined()
        expect(JSON.stringify(other)).toContain("Alternative Code voice")
        expect(JSON.stringify(other)).not.toContain("Original pinned voice")
        for (const secret of ["Secret", "test-key", "Edited on disk", source.id]) {
          expect(JSON.stringify([bound, other])).not.toContain(secret)
        }
        expect(yield* sessions.list()).toEqual(list)
        expect(yield* sessions.get(source.id)).toEqual(before)
        expect(yield* sessions.messages({ sessionID: source.id })).toEqual(messages)
        expect(yield* status.get(source.id)).toEqual(busy)
        expect(PromptCaches.souls.has(source.id)).toBeFalse()
        yield* status.set(source.id, { type: "idle" })
        yield* sessions.remove(source.id)
      }).pipe(Effect.provideService(Soul.directory, path.join(dir, "souls"))),
    { config },
  ),
)

it.live("Chat validates both bindings and shares only the explicit selection across companions", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const companions = yield* Companion.Service
        const souls = yield* Soul.Service
        const sessions = yield* Session.Service
        const status = yield* SessionStatus.Service
        const existing = (id: string) =>
          seedCompanion({ id, soul: "Voice of " + id, files: { "MEMORY.md": "Private memory of " + id } })
        const owner = yield* existing("owner")
        const guest = yield* existing("guest")
        yield* companions.update(guest.id, { name: "Guest nickname", userName: "Private user detail" })
        yield* souls.create({ id: guest.soulID, name: "Guest", content: "Code namesake" })
        yield* Effect.promise(() =>
          Bun.write(path.join(owner.directory, "redcode.json"), JSON.stringify(config(llm.url))),
        )
        yield* Effect.gen(function* () {
          const main = yield* sessions.create({ mode: "chat", companionID: owner.id })
          const original = yield* sessions.get(main.id)
          yield* status.set(main.id, { type: "busy" })
          const chat: SideChat.Input = { ...input, mode: "chat", context: "Owner's conversation" }
          const target = { ...chat, companionID: guest.id, context: undefined, selection: "Shared passage" }
          for (const fields of [
            { ...chat, soul: "guest" },
            { ...chat, companionID: guest.id },
            { ...target, companionID: "absent" },
          ])
            expect(yield* ask(main.id, fields)).toEqual([{ type: "error", code: "identity" }])
          const owned = yield* companions.getSoul(owner.id)
          yield* Effect.promise(() => Bun.write(owned!.path, "# Changed after binding"))
          yield* llm.text("Owner reply")
          yield* llm.text("Guest reply")
          expect((yield* ask(main.id, chat)).at(-1)).toEqual({ type: "done" })
          expect((yield* ask(main.id, target)).at(-1)).toEqual({ type: "done" })
          expect(yield* llm.calls).toBe(2)
          const [first, second] = (yield* llm.inputs).map((body) => JSON.stringify(body))
          expect(first).toContain("Voice of owner")
          expect(first).toContain(chat.context!)
          expect(second).toContain("Voice of guest")
          expect(second).toContain("Guest nickname")
          expect(second).toContain(target.selection)
          expect(second).not.toContain("Voice of owner")
          expect(second).not.toContain(chat.context!)
          for (const secret of ["Private memory", "Private user detail", "Code namesake", "Changed after binding"]) {
            expect(first + second).not.toContain(secret)
          }
          for (const profile of [owner, guest]) {
            const memory = Bun.file(path.join(profile.directory, "MEMORY.md"))
            expect(yield* Effect.promise(() => memory.text())).toBe("Private memory of " + profile.id)
          }
          expect(yield* sessions.get(main.id)).toEqual(original)
          expect(yield* sessions.messages({ sessionID: main.id })).toBeEmpty()
          expect((yield* status.get(main.id)).type).toBe("busy")
          yield* status.set(main.id, { type: "idle" })
          yield* sessions.remove(main.id)
        }).pipe(provideInstance(owner.directory))
      }).pipe(
        Effect.provideService(Companion.directory, path.join(dir, "companions")),
        Effect.provideService(Soul.directory, path.join(dir, "souls")),
      ),
    { config },
  ),
)

it.live("rejects invalid source, workspace, mode, identity and model before transport", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const source = yield* sessions.create()
        const souls = yield* Soul.Service
        // This 15,200-byte Soul fits on disk but expands to 19,000 bytes when the 8-byte key is masked.
        yield* souls.create({ id: "expanded", name: "Masked", content: "test-key".repeat(1_900) })
        expect(yield* ask(source.id, { ...input, soul: "expanded" })).toEqual([{ type: "error", code: "identity" }])
        const missing: SideChat.Event[] = [{ type: "error", code: "source" }]
        expect(yield* ask(SessionID.descending())).toEqual(missing)
        const child = yield* sessions.create({ parentID: source.id, mode: "code" })
        expect(yield* ask(child.id)).toEqual(missing)
        yield* sessions.remove(child.id)
        expect(yield* ask(source.id, { ...input, mode: "chat" })).toEqual(missing)
        expect(yield* ask(source.id).pipe(provideInstance(path.dirname(dir)))).toEqual(missing)
        expect(yield* ask(source.id).pipe(Effect.provideService(WorkspaceRef, WorkspaceID.ascending()))).toEqual(
          missing,
        )
        expect(yield* ask(source.id, { ...input, companionID: "wrong" })).toEqual([{ type: "error", code: "identity" }])
        expect(yield* ask(source.id, { ...input, soul: "unknown" })).toEqual([{ type: "error", code: "identity" }])
        expect(yield* ask(source.id, { ...input, model: { ...model, modelID: "absent" } })).toEqual([
          { type: "error", code: "model" },
        ])
        expect(yield* ask(source.id, input, AbortSignal.abort())).toEqual([{ type: "error", code: "cancelled" }])
        expect(yield* llm.calls).toBe(0)
        yield* sessions.remove(source.id)
      }).pipe(Effect.provideService(Soul.directory, path.join(dir, "souls"))),
    { config },
  ),
)

it.live("a single dispatch never continues truncation, exposes provider errors or executes tools", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const source = yield* sessions.create()
        yield* llm.error(503, { error: { message: "secret failed request" } })
        yield* llm.tool("bash", { command: "never" })
        yield* llm.reason("no visible answer")
        yield* llm.push(raw({ chunks: [{ choices: [{ delta: { content: "partial" }, finish_reason: "length" }] }] }))
        yield* llm.text("x".repeat(15_999) + "😸")
        expect(yield* ask(source.id)).toEqual([{ type: "error", code: "failed" }])
        expect(yield* ask(source.id)).toEqual([{ type: "error", code: "failed" }])
        expect(yield* ask(source.id)).toEqual([{ type: "error", code: "empty" }])
        expect(yield* ask(source.id)).toEqual([
          { type: "delta", text: "partial" },
          { type: "error", code: "limit" },
        ])
        expect(yield* ask(source.id)).toEqual([
          { type: "delta", text: "x".repeat(15_999) },
          { type: "error", code: "limit" },
        ])
        expect(yield* llm.calls).toBe(5)
        expect(yield* sessions.messages({ sessionID: source.id })).toBeEmpty()
        yield* sessions.remove(source.id)
      }).pipe(Effect.provideService(Soul.directory, path.join(dir, "souls"))),
    { config },
  ),
)

it.live("closing a response body aborts the provider even without a request signal", function* () {
  const closed = Promise.withResolvers<void>()
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: 0, hostname: "127.0.0.1",
        fetch(req) {
          req.signal.addEventListener("abort", () => closed.resolve(), { once: true })
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"first"}}]}\n\n'))
              },
              cancel: () => closed.resolve(),
            }),
            { headers: { "Content-Type": "text/event-stream" } },
          )
        },
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  )
  yield* provideTmpdirInstance(
    (dir) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const source = yield* sessions.create()
        const stream = yield* SideChat.make
        const events = yield* stream(source.id, input)
        expect(yield* events.pipe(Stream.take(1), Stream.runCollect)).toEqual([{ type: "delta", text: "first" }])
        yield* awaitWithTimeout(Effect.promise(() => closed.promise), "upstream request stayed open")
        yield* sessions.remove(source.id)
      }).pipe(Effect.provideService(Soul.directory, path.join(dir, "souls"))),
    { config: config(`http://127.0.0.1:${server.port}/v1`) },
  )
})

it.live("standalone text has no source session, tool executor, or previous story", () =>
  provideTmpdirServer(
    ({ llm }) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const before = yield* sessions.list()
        const generate = yield* SideChat.makeStandalone
        yield* llm.text("First scene")
        expect(yield* generate({ model, prompt: "A story near the sea" })).toBe("First scene")
        yield* llm.text("Another scene")
        expect(yield* generate({ model, prompt: "A story in the mountains" })).toBe("Another scene")
        const [, second] = yield* llm.inputs
        expect(second.messages).toEqual([{ role: "user", content: "A story in the mountains" }])
        expect(second.stream).toBeTrue()
        expect(second.tools).toBeUndefined()
        expect(second.previous_response_id).toBeUndefined()
        expect(yield* sessions.list()).toEqual(before)
        expect(yield* generate({ model, prompt: "Cancelled" }, AbortSignal.abort())).toBeUndefined()
        expect(yield* llm.inputs).toHaveLength(2)
      }),
    { config },
  ),
)
