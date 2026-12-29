import { afterEach, describe, expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Global } from "@redcode-ai/core/global"
import * as Log from "@redcode-ai/core/util/log"
import { Effect } from "effect"
import type { Companion } from "@/companion/companion"
import { Server } from "@/server/server"
import { advanceAuth } from "@/auth/revision"
import type { Provider } from "@/provider/provider"
import { MessageID, PartID } from "@/session/schema"
import type { Session } from "@/session/session"
import { seedCompanion } from "../fixture/companion"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"
import { it } from "../lib/effect"
import { TestLLMServer } from "../lib/llm-server"
import { testProviderConfig } from "../lib/test-provider"

void Log.init({ print: false })

const created: string[] = []
const request = Effect.fn("Test.companionRequest")(function* (
  url: string,
  directory: string,
  body?: unknown,
  method?: string,
) {
  return yield* Effect.promise(async () =>
    Server.Default().app.request(url, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: { "content-type": "application/json", "x-redcode-directory": directory },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  )
})
const json = <T>(response: Response) => Effect.promise(async () => (await response.json()) as T)

const existingCompanion = Effect.fn("Test.existingCompanion")(function* () {
  const directory = yield* Effect.acquireRelease(
    Effect.promise(() => tmpdir()),
    (value) => Effect.promise(() => value[Symbol.asyncDispose]()),
  )
  const id = `api-companion-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`
  created.push(id)
  const profile = yield* seedCompanion({
    id,
    name: "Mira",
    soul: "# Mira\nA familiar, thoughtful companion.",
    files: { "MEMORY.md": "We made a paper lantern together." },
  })
  return { directory: directory.path, profile }
})

afterEach(async () => {
  await disposeAllInstances()
  // 261117 Red Windows file handles may outlive disposed instances until GC.
  Bun.gc(true)
  for (const id of created.splice(0)) {
    await fs.rm(path.join(Global.Path.home, ".redcode", "companions", id), { recursive: true, force: true })
  }
  await resetDatabase()
})

describe("companion HTTP session boundary", () => {
  it.live("only the current desktop voice route can submit a recording to the companion", () =>
    Effect.gen(function* () {
      const { profile } = yield* existingCompanion()
      const llm = yield* TestLLMServer
      const fixture = testProviderConfig(llm.url).provider.test
      const model = { providerID: "openai", modelID: "astra-fast" }
      const config = { enabled_providers: ["openai"], provider: { openai: {
        npm: "@ai-sdk/openai", options: fixture.options,
        models: { [model.modelID]: {
          ...fixture.models["test-model"], id: "gpt-6.3-astra", attachment: true,
          modalities: { input: ["text", "image", "audio"], output: ["text"] },
        } },
      } } }
      yield* Effect.promise(() => fs.writeFile(path.join(profile.directory, "redcode.json"), JSON.stringify(config), "utf8"))
      const client = process.env.REDCODE_CLIENT
      const electron = Object.getOwnPropertyDescriptor(process.versions, "electron")
      yield* Effect.addFinalizer(() => Effect.sync(() => {
        if (client === undefined) delete process.env.REDCODE_CLIENT
        else process.env.REDCODE_CLIENT = client
        if (electron) Object.defineProperty(process.versions, "electron", electron)
        else Reflect.deleteProperty(process.versions, "electron")
      }))
      Object.defineProperty(process.versions, "electron", { configurable: true, value: "fixture" })
      process.env.REDCODE_CLIENT = "desktop"
      const catalog = yield* json<Provider.ConfigProvidersResult>(yield* request("/config/providers", profile.directory))
      const route = catalog.providers.find((p) => p.id === "openai")?.models[model.modelID]?.options.redspaceVoiceRoute
      if (typeof route !== "string") throw new Error("Missing voice route")
      const chat = yield* json<Session.Info>(yield* request("/session", profile.directory, {
        title: "Original audio", mode: "chat", companionID: profile.id,
      }))
      const url = "data:audio/wav;base64,UklGRg=="
      const send = (tag: string) => Effect.promise(() => Promise.resolve(Server.Default().app.request(`/session/${chat.id}/prompt_async`, {
        method: "POST",
        headers: { "x-redcode-directory": profile.directory, "content-type": "application/json",
          "x-redspace-input": "desktop", "x-redspace-voice": tag },
        body: JSON.stringify({ messageID: MessageID.ascending(), model, parts: [
          { id: PartID.ascending(), type: "file", mime: "audio/wav", filename: "voice.wav", url },
          { type: "text", text: "", synthetic: true, ignored: true },
        ] }),
      })))
      expect((yield* send("wrong")).status).toBe(400)
      yield* llm.text("I heard you.")
      expect((yield* send(route)).status).toBe(204)
      yield* llm.wait(1).pipe(Effect.timeout("10 seconds"))
      expect((yield* llm.inputs)[0]?.input).toContainEqual({ role: "user", content: [{ type: "input_audio", audio_url: url }] })
      advanceAuth("openai")
      expect((yield* send(route)).status).toBe(400)
      expect(yield* llm.calls).toBe(1)
    }).pipe(Effect.provide(TestLLMServer.layer)),
  )

  it.live("rejects archive imports and omits the endpoint from the public API", () =>
    Effect.gen(function* () {
      const endpoint = "/companion/import"
      const api = yield* Effect.promise(Server.openapi)
      expect(api.paths[endpoint]).toBeUndefined()
      const { directory } = yield* existingCompanion()
      const response = yield* request(endpoint, directory, { source: "legacy-profile" })
      expect(response.status).toBe(404)
    }),
  )

  it.live("creates at most two profiles and retries a request after both places are filled", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (value) => Effect.promise(() => value[Symbol.asyncDispose]()),
      )
      const first = yield* request("/companion", dir.path, { requestID: "http-first" })
      expect(first.status).toBe(200)
      const one = yield* json<Companion.InitializeResult>(first)
      created.push(one.profile.id)
      expect(one.profile.introduction).toBe("available")
      const second = yield* request("/companion", dir.path, { requestID: "http-second" })
      expect(second.status).toBe(200)
      const two = yield* json<Companion.InitializeResult>(second)
      created.push(two.profile.id)
      expect((yield* request("/companion", dir.path, { requestID: "http-third" })).status).toBe(409)
      const retry = yield* request("/companion", dir.path, { requestID: "http-first" })
      expect(yield* json(retry)).toMatchObject({ created: false, profile: { id: one.profile.id } })
      expect((yield* request("/companion", dir.path, { requestID: "bad request id" })).status).toBe(400)
      const updated = yield* request(
        `/companion/${one.profile.id}`,
        dir.path,
        { name: "Luna", userName: "Rowan", introduction: "active" },
        "PATCH",
      )
      expect(updated.status).toBe(200)
      expect(yield* json(updated)).toMatchObject({
        companionName: "Luna",
        userName: "Rowan",
        profile: { introduction: "active" },
        paths: { identity: path.join(one.profile.directory, "IDENTITY.md") },
      })
      expect(
        (yield* request(`/companion/${one.profile.id}`, dir.path, { user: "notes", userName: "name" }, "PATCH")).status,
      ).toBe(400)
      const empty = yield* request(
        `/companion/${one.profile.id}`,
        dir.path,
        { name: "", userName: "", introduction: "complete" },
        "PATCH",
      )
      expect(yield* json(empty)).toMatchObject({
        companionName: "",
        userName: "",
        profile: { name: "Chat", introduction: "complete" },
      })
      expect(yield* json(yield* request(`/companion/${two.profile.id}`, dir.path))).toMatchObject({
        companionName: "",
        userName: "",
        profile: { introduction: "available" },
      })
    }),
  )

  it.live("initializes Chat, reads and updates settings, and preserves the original Soul", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (value) => Effect.promise(() => value[Symbol.asyncDispose]()),
      )
      const first = yield* request("/companion/initialize", dir.path, undefined, "POST")
      expect(first.status).toBe(200)
      const initialized = yield* json<Companion.InitializeResult>(first)
      expect(initialized.created).toBe(true)
      created.push(initialized.profile.id)
      expect(initialized.profile.needsSetup).toBe(true)
      const again = yield* request("/companion/initialize", dir.path, undefined, "POST")
      expect(yield* json(again)).toMatchObject({ created: false, profile: { id: initialized.profile.id } })
      const endpoint = `/companion/${initialized.profile.id}`
      const read = yield* request(endpoint, dir.path)
      expect(read.status).toBe(200)
      const details = yield* json<Companion.Details>(read)
      expect(details.paths.soul).toBe(
        path.join(path.dirname(initialized.profile.directory), "souls", `${initialized.profile.soulID}.md`),
      )
      const originalSoul = yield* Effect.promise(() => Bun.file(details.paths.soul).text())
      const updated = yield* request(
        endpoint,
        dir.path,
        { name: "自定义伙伴", user: "# 我的资料\n\n喜欢具体的例子。\n" },
        "PATCH",
      )
      expect(updated.status).toBe(200)
      expect(yield* json(updated)).toMatchObject({
        profile: { name: "自定义伙伴", needsSetup: true, introduction: "available" },
        user: "# 我的资料\n\n喜欢具体的例子。\n",
      })
      expect(yield* Effect.promise(() => Bun.file(details.paths.soul).text())).toBe(originalSoul)
      expect((yield* request(endpoint, dir.path, { name: "bad\nname" }, "PATCH")).status).toBe(400)
      expect((yield* request("/companion/no-such-profile", dir.path)).status).toBe(404)
      expect((yield* request("/companion/no-such-profile", dir.path, {}, "PATCH")).status).toBe(404)
      const chat = yield* request("/session", initialized.profile.directory, {
        mode: "chat",
        companionID: initialized.profile.id,
      })
      expect(chat.status).toBe(200)
      expect(yield* json(chat)).toMatchObject({ mode: "chat", soul: initialized.profile.soulID })
    }),
  )

  it.live("lists an existing identity and persists its Chat binding and private Soul", () =>
    Effect.gen(function* () {
      const { directory, profile } = yield* existingCompanion()
      const listed = yield* request("/companion", directory)
      expect(listed.status).toBe(200)
      expect(yield* json<Companion.Info[]>(listed)).toContainEqual(profile)

      const created = yield* request("/session", profile.directory, {
        mode: "chat",
        companionID: profile.id,
      })
      expect(created.status, yield* Effect.promise(() => created.clone().text())).toBe(200)
      const chat = yield* json<Session.Info>(created)
      expect(chat).toMatchObject({
        mode: "chat",
        companionID: profile.id,
        soul: profile.soulID,
        directory: profile.directory,
      })
      expect(chat.soulBodyHash).toBeTruthy()

      yield* Effect.promise(disposeAllInstances)
      const restored = yield* request(`/session/${chat.id}`, profile.directory)
      expect(restored.status).toBe(200)
      expect(yield* json<Session.Info>(restored)).toMatchObject({
        id: chat.id,
        mode: "chat",
        companionID: profile.id,
        soul: profile.soulID,
        soulBodyHash: chat.soulBodyHash,
      })
      const soul = yield* request(`/soul/${profile.soulID}`, profile.directory)
      expect(soul.status).toBe(404)
      const settings = yield* request(`/companion/${profile.id}`, profile.directory)
      expect(settings.status).toBe(200)
      const settingsBody = yield* json<Companion.Details>(settings)
      expect(settingsBody.profile).toMatchObject({ id: profile.id, name: "Mira", soulID: profile.id })
      expect(yield* Effect.promise(() => Bun.file(settingsBody.paths.soul).text())).toContain(
        "# Mira\nA familiar, thoughtful companion.",
      )
      expect(yield* Effect.promise(() => Bun.file(settingsBody.paths.memory).text())).toBe(
        "We made a paper lantern together.",
      )
    }),
  )

  it.live("returns 400 for wrong directories, missing companions and mixed Code or Soul identities", () =>
    Effect.gen(function* () {
      const { directory, profile } = yield* existingCompanion()
      expect(
        (yield* request("/session", directory, {
          mode: "chat",
          companionID: profile.id,
        })).status,
      ).toBe(400)
      for (const body of [
        { mode: "chat" },
        { mode: "chat", companionID: "missing-companion" },
        { mode: "code", companionID: profile.id },
        { companionID: profile.id },
        { mode: "chat", companionID: profile.id, soul: "another-soul" },
      ]) {
        const response = yield* request("/session", profile.directory, body)
        expect(response.status).toBe(400)
      }
      const sessions = yield* request(`/session?directory=${encodeURIComponent(profile.directory)}`, profile.directory)
      expect(sessions.status).toBe(200)
      expect(yield* json<Session.Info[]>(sessions)).toEqual([])
    }),
  )

  it.live("forks preserve the Chat identity and reject a fork in another directory", () =>
    Effect.gen(function* () {
      const { directory, profile } = yield* existingCompanion()
      const response = yield* request("/session", profile.directory, {
        mode: "chat",
        companionID: profile.id,
      })
      expect(response.status, yield* Effect.promise(() => response.clone().text())).toBe(200)
      const chat = yield* json<Session.Info>(response)
      const forked = yield* request(`/session/${chat.id}/fork`, profile.directory, {})
      expect(forked.status).toBe(200)
      const fork = yield* json<Session.Info>(forked)
      expect(fork.id).not.toBe(chat.id)
      expect(fork).toMatchObject({
        mode: "chat",
        companionID: profile.id,
        soul: profile.soulID,
        soulBodyHash: chat.soulBodyHash,
        directory: profile.directory,
      })
      expect((yield* request(`/session/${chat.id}/fork`, directory, {})).status).toBe(400)
    }),
  )
})
