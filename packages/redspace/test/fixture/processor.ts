import { NodeFileSystem } from "@effect/platform-node"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { Effect, Layer } from "effect"
import path from "path"
import { Agent } from "@/agent/agent"
import { Bus } from "@/bus"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Image } from "@/image/image"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { Provider } from "@/provider/provider"
import type { LLM } from "@/session/llm"
import { SessionProcessor } from "@/session/processor"
import { Session } from "@/session/session"
import { Snippet } from "@/session/snippet"
import { SessionStatus } from "@/session/status"
import { Snapshot } from "@/snapshot"
import { SyncEvent } from "@/sync"
import { agent, assistant, noSessionSummary, ref, user } from "./session"

const status = SessionStatus.layer.pipe(Layer.provideMerge(Bus.layer))
const infra = Layer.mergeAll(NodeFileSystem.layer, CrossSpawnSpawner.defaultLayer)
const deps = Layer.mergeAll(
  Session.defaultLayer,
  Snapshot.defaultLayer,
  Agent.defaultLayer,
  Permission.defaultLayer,
  Plugin.defaultLayer,
  Config.defaultLayer,
  Provider.defaultLayer,
  status,
  SyncEvent.defaultLayer,
  EventV2Bridge.defaultLayer,
  Snippet.defaultLayer,
).pipe(Layer.provideMerge(infra))

export const processorLayer = SessionProcessor.layer.pipe(
  Layer.provide(noSessionSummary),
  Layer.provide(Image.defaultLayer),
  Layer.provide(RuntimeFlags.layer({})),
  Layer.provideMerge(deps),
)

export const processorServices = Effect.gen(function* () {
  const processors = yield* SessionProcessor.Service
  const session = yield* Session.Service
  const provider = yield* Provider.Service
  return { processors, session, provider }
})

export const processorTurn = Effect.fn("TestSession.processorTurn")(function* (directory: string, text: string) {
  const { processors, session, provider } = yield* processorServices
  const chat = yield* session.create({})
  const parent = yield* user(chat.id, text)
  const msg = yield* assistant(chat.id, parent.id, path.resolve(directory))
  const model = yield* provider.getModel(ref.providerID, ref.modelID)
  const handle = yield* processors.create({ assistantMessage: msg, sessionID: chat.id, model })
  const input: LLM.StreamInput = {
    user: parent,
    sessionID: chat.id,
    model,
    agent: agent(),
    system: [],
    messages: [{ role: "user", content: text }],
    tools: {},
  }
  return { chat, msg, handle, input }
})
