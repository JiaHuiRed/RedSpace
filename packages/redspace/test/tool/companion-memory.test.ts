import { describe, expect } from "bun:test"
import { Cause, Clock, Effect, Exit, Layer } from "effect"
import * as TestClock from "effect/testing/TestClock"
import fs from "node:fs/promises"
import path from "node:path"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { Agent } from "@/agent/agent"
import { BackgroundJob } from "@/background/job"
import { Bus } from "@/bus"
import { Companion } from "@/companion/companion"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Permission } from "@/permission"
import { ModelID, ProviderID } from "@/provider/schema"
import { SessionStatus } from "@/session/status"
import { WorkspaceVisitTool } from "@/tool/workspace-visit"
import { ShellPoll } from "@/tool/shell/poll"
import { MessageID, PartID, type SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { Soul } from "@/soul"
import { Storage } from "@/storage/storage"
import { SyncEvent } from "@/sync"
import { CompanionMemoryTool } from "@/tool/companion-memory"
import * as Tool from "@/tool/tool"
import { Truncate } from "@/tool/truncate"
import { seedCompanion } from "../fixture/companion"
import { provideInstance, tmpdirScoped } from "../fixture/fixture"
import { assistant, user } from "../fixture/session"
import { testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(
    SessionStatus.defaultLayer,
    Companion.defaultLayer,
    Soul.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
    Agent.defaultLayer,
    Truncate.defaultLayer,
    Session.layer.pipe(
      Layer.provide(Bus.layer),
      Layer.provide(Storage.defaultLayer),
      Layer.provide(SyncEvent.defaultLayer),
      Layer.provide(RuntimeFlags.layer({ experimentalWorkspaces: false })),
      Layer.provide(BackgroundJob.defaultLayer),
    ),
  ),
)

function withCompanion<A, E, R>(body: (profile: Companion.Info, chat: Session.Info) => Effect.Effect<A, E, R>) {
  return Effect.gen(function* () {
    const temp = yield* tmpdirScoped()
    return yield* Effect.gen(function* () {
      const profile = yield* seedCompanion({
        id: "mira",
        name: "Mira",
        timezone: "Pacific/Kiritimati",
        soul: "# Mira\nA familiar companion who remembers shared experiences.\n",
        files: {
          "MEMORY.md": "Our garden has a blue gate.\n",
          "USER.md": "The user calls the garden the quiet corner.\n",
          "IDENTITY.md": "Mira is the keeper of our garden diary.\n",
          "memory/2026-03-09.md": "The private garden phrase is SYNTHETIC_PRIVATE_PHRASE.\n",
        },
      })
      return yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ mode: "chat", companionID: profile.id })
        return yield* body(profile, chat).pipe(Effect.ensuring(sessions.remove(chat.id).pipe(Effect.ignore)))
      }).pipe(provideInstance(profile.directory))
    }).pipe(
      Effect.provideService(Companion.directory, path.join(temp, "companions")),
      Effect.provideService(Soul.directory, path.join(temp, "souls")),
    )
  })
}

function permissions(sessionID: SessionID, rules: Permission.Ruleset = []) {
  const requests: Parameters<Tool.Context["ask"]>[0][] = []
  const ruleset: Permission.Ruleset = [{ permission: "*", pattern: "*", action: "allow" }, ...rules]
  const context: Tool.Context = {
    sessionID,
    messageID: MessageID.ascending(),
    callID: "companion-memory-test",
    agent: "build",
    abort: AbortSignal.any([]),
    messages: [],
    metadata: () => Effect.void,
    ask: (request) =>
      Effect.sync(() => {
        requests.push(request)
        for (const pattern of request.patterns) {
          if (Permission.evaluate(request.permission, pattern, ruleset).action === "deny")
            throw new Permission.DeniedError({ ruleset })
        }
      }),
  }
  return { context, requests }
}

const run = Effect.fn("CompanionMemoryTest.run")(function* (
  args: Tool.InferParameters<typeof CompanionMemoryTool>,
  context: Tool.Context,
) {
  const info = yield* CompanionMemoryTool
  const tool = yield* info.init()
  return yield* tool.execute(args, context)
})

function failure<A, E>(exit: Exit.Exit<A, E>) {
  expect(Exit.isFailure(exit)).toBe(true)
  if (Exit.isSuccess(exit)) throw new Error("Expected the memory tool to reject the operation")
  return Cause.squash(exit.cause)
}

it.live("visits a running workspace from home and follows its session to the local notes", () =>
  withCompanion((_, chat) => Effect.gen(function* () {
    const workspace = yield* tmpdirScoped({ git: true })
    const sessions = yield* Session.Service
    const status = yield* SessionStatus.Service
    const code = yield* Effect.gen(function* () {
      const row = yield* sessions.create({})
      const messageID = MessageID.ascending()
      yield* sessions.updateMessage({
        role: "user", sessionID: row.id, id: messageID, summary: { diffs: [] }, time: { created: Date.now() }, agent: "build",
        model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
      })
      yield* sessions.updatePart({
        type: "text", sessionID: row.id, messageID, id: PartID.ascending(), text: "Measure orchard load time",
      })
      yield* status.set(row.id, { type: "busy" })
      return row
    }).pipe(provideInstance(workspace))
    const visit = yield* (yield* WorkspaceVisitTool).init()
    const { context } = permissions(chat.id)
    const page = yield* visit.execute({ directory: code.directory }, context)
    expect(JSON.parse(page.output).sessions).toMatchObject([{ sessionID: code.id, activity: "busy" }])
    yield* status.set(code.id, { type: "idle" }).pipe(provideInstance(workspace))
    const detail = yield* visit.execute({ sessionID: code.id }, context)
    expect(JSON.parse(detail.output)).toMatchObject({
      activity: "idle", directory: code.directory, notes: path.join(code.directory, ".redcode", "RedSpace.md"),
      recent: [{ role: "user", text: "Measure orchard load time" }],
    })
    yield* sessions.remove(code.id).pipe(provideInstance(workspace))
  })),
)

it.live("workspace_visit keeps a long turn tied to its request without exposing pending input", () =>
  withCompanion((_, chat) => Effect.gen(function* () {
    const workspace = yield* tmpdirScoped({ git: true })
    const sessions = yield* Session.Service
    const visit = yield* (yield* WorkspaceVisitTool).init()
    const { context } = permissions(chat.id)
    const { code, prompt } = yield* Effect.gen(function* () {
      const code = yield* sessions.create({})
      const prompt = yield* user(code.id, "Check the orchard tests")
      for (const flag of [{ synthetic: true }, { ignored: true }]) {
        yield* sessions.updatePart({
          type: "text", sessionID: code.id, messageID: prompt.id, id: PartID.ascending(), text: "private-context", ...flag,
        })
      }
      yield* assistant(code.id, prompt.id, workspace)
      return { code, prompt }
    }).pipe(provideInstance(workspace))
    const target = { sessionID: code.id }
    const short = yield* visit.execute(target, context)
    expect(JSON.parse(short.output).latestReplyTo).toBeUndefined()
    expect(short.output.split("Check the orchard tests")).toHaveLength(2)
    yield* Effect.gen(function* () {
      for (let i = 0; i < 6; i++) yield* assistant(code.id, prompt.id, workspace)
      for (const delivery of ["queued", "pending_steer"] as const) {
        const next = yield* user(code.id, "pending-secret")
        yield* sessions.updateMessage({ ...next, delivery })
      }
    }).pipe(provideInstance(workspace))
    const detail = yield* visit.execute(target, context)
    const { recent, latestReplyTo } = JSON.parse(detail.output)
    expect(latestReplyTo).toEqual({ time: prompt.time.created, text: "Check the orchard tests" })
    expect(recent).toHaveLength(6)
    expect(recent.slice(-2)).toMatchObject([{ delivery: "queued" }, { delivery: "pending_steer" }])
    expect(detail.output).not.toContain("pending-secret")
    expect(detail.output).not.toContain("private-context")
    const page = yield* visit.execute({ directory: code.directory }, context)
    expect(page.output).not.toContain("Check the orchard tests")
    yield* sessions.remove(code.id).pipe(provideInstance(workspace))
  })),
)

it.live("workspace_visit reports shell receipts rather than completion of the launch tool", () =>
  withCompanion((_, chat) => Effect.gen(function* () {
    const workspace = yield* tmpdirScoped({ git: true })
    const sessions = yield* Session.Service
    const code = yield* Effect.gen(function* () {
      const row = yield* sessions.create({})
      const prompt = yield* user(row.id, "Check jobs")
      const job = { backgroundJob: { dir: "private-dir", pid: 123 }, exit: null }
      const batch = Effect.fnUntraced(function* (tools: [string, Record<string, unknown>][], input = {}) {
        const message = yield* assistant(row.id, prompt.id, workspace)
        for (const [tool, metadata] of tools) {
          const id = PartID.ascending()
          yield* sessions.updatePart({
            type: "tool", id, callID: id, sessionID: row.id, messageID: message.id, tool,
            state: {
              status: "completed", input, output: "private-output", title: "job", metadata,
              time: { start: 1, end: 2 },
            },
          })
        }
      })
      yield* batch([
        ["read", {}],
        ["bash", job],
        ["bash", { ...job, backgroundStopped: true, backgroundExit: "exit 1", exit: 1 }],
        ["bash", { ...job, backgroundExit: "exit 0", exit: 0 }],
        ["bash", { ...job, backgroundExit: "exit 7", exit: 7 }],
        ["bash", { ...job, backgroundExit: "signal SIGTERM" }],
        ["bash", { ...job, backgroundExit: "exit unknown" }],
      ])
      yield* batch([
        ["read", {}],
        ["bash", {}],
        ["bash", { ...job, timedOut: true }],
        ["bash", { ...job, blocked: true }],
        ["bash", { exit: null, signal: "SIGINT" }],
      ])
      yield* batch([
        ["bash", { exit: 0 }],
        ["bash", { exit: 0, polledExit: null }],
        ["bash", { exit: 0, polledExit: 5 }],
        ["bash", { exit: 0, polledExit: "SIGTERM" }],
        ["bash", { exit: 0, polledExit: 0 }],
        ["bash", { exit: 0, polledExit: null, polledStopped: true }],
      ], { command: ShellPoll.COMMAND })
      return row
    }).pipe(provideInstance(workspace))
    const visit = yield* (yield* WorkspaceVisitTool).init()
    const { context, requests } = permissions(chat.id)
    const detail = yield* visit.execute({ sessionID: code.id }, context)
    expect(requests).toMatchObject([{ permission: "session_query", patterns: [code.directory] }])
    const { recent } = JSON.parse(detail.output)
    expect(recent[1].tools).toEqual([
      { name: "bash", status: "background" },
      { name: "bash", status: "stopped", exit: 1 },
      { name: "bash", status: "completed", exit: 0 },
      { name: "bash", status: "error", exit: 7 },
      { name: "bash", status: "error", signal: "SIGTERM" },
      { name: "bash", status: "unknown" },
    ])
    expect(recent[2].tools).toEqual([
      { name: "read", status: "completed" },
      { name: "bash", status: "unknown" },
      { name: "bash", status: "error" },
      { name: "bash", status: "blocked" },
      { name: "bash", status: "error", signal: "SIGINT" },
    ])
    expect(recent[3].tools).toEqual([
      { name: "bash", operation: "poll", status: "unknown" },
      { name: "bash", operation: "poll", status: "unknown" },
      { name: "bash", operation: "poll", status: "error", exit: 5 },
      { name: "bash", operation: "poll", status: "error", signal: "SIGTERM" },
      { name: "bash", operation: "poll", status: "completed", exit: 0 },
      { name: "bash", operation: "poll", status: "stopped" },
    ])
    yield* sessions.remove(code.id).pipe(provideInstance(workspace))
  })),
)

describe("companion_memory binding and permissions", () => {
  it.live("reads the memories selected by a persisted Chat binding", () =>
    withCompanion((profile, chat) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        expect((yield* sessions.get(chat.id)).companionID).toBe(profile.id)
        const captured = permissions(chat.id)
        const result = yield* run({ action: "read", path: "MEMORY.md" }, captured.context)
        expect(JSON.parse(result.output.split("\n", 1)[0]!).path).toBe("MEMORY.md")
        expect(result.output).toContain("\n\nOur garden has a blue gate.\n")
        expect(result.metadata.companionID).toBe(profile.id)
        expect(captured.requests).toHaveLength(1)
        expect(captured.requests[0]?.permission).toBe("read")
        expect(captured.requests[0]?.patterns).toEqual([path.join(profile.directory, "MEMORY.md")])
      }),
    ),
  )

  it.live("honors a file-specific MEMORY.md deny even when all other reads are allowed", () =>
    withCompanion((profile, chat) =>
      Effect.gen(function* () {
        const captured = permissions(chat.id, [{ permission: "read", pattern: "**/MEMORY.md", action: "deny" }])
        const exit = yield* run({ action: "read", path: "MEMORY.md" }, captured.context).pipe(Effect.exit)
        expect(failure(exit)).toBeInstanceOf(Permission.DeniedError)
        expect(captured.requests.flatMap((request) => request.patterns)).toEqual([
          path.join(profile.directory, "MEMORY.md"),
        ])
      }),
    ),
  )

  it.live("checks the exact diary date in the companion timezone before writing", () =>
    withCompanion((profile, chat) =>
      Effect.gen(function* () {
        const clock = yield* TestClock.make()
        yield* clock.setTime(Date.UTC(2026, 10, 17, 12, 30))
        const diary = path.join(profile.directory, "memory", "2026-11-18.md")
        const before = "An existing diary entry.\n"
        yield* Effect.promise(() => fs.writeFile(diary, before))
        const captured = permissions(chat.id, [{ permission: "edit", pattern: diary, action: "deny" }])
        const exit = yield* run({ action: "remember", text: "This must not be saved." }, captured.context).pipe(
          Effect.provideService(Clock.Clock, clock),
          Effect.exit,
        )
        expect(failure(exit)).toBeInstanceOf(Permission.DeniedError)
        expect(captured.requests).toHaveLength(1)
        expect(captured.requests[0]?.permission).toBe("edit")
        expect(captured.requests[0]?.patterns).toEqual([diary])
        expect(yield* Effect.promise(() => fs.readFile(diary, "utf8"))).toBe(before)
        expect(
          yield* Effect.promise(() => fs.readdir(path.join(profile.directory, "..", "entries")).catch(() => [])),
        ).toEqual([])
      }),
    ),
  )

  it.live("writes only the approved diary when midnight passes during permission approval", () =>
    withCompanion((profile, chat) =>
      Effect.gen(function* () {
        const clock = yield* TestClock.make()
        yield* clock.setTime(Date.UTC(2026, 10, 17, 12, 30))
        const captured = permissions(chat.id)
        const result = yield* run(
          { action: "remember", text: "We finished the garden bench." },
          {
            ...captured.context,
            ask: (request) =>
              captured.context.ask(request).pipe(Effect.andThen(clock.setTime(Date.UTC(2026, 10, 18, 12, 30)))),
          },
        ).pipe(Effect.provideService(Clock.Clock, clock))
        const saved = JSON.parse(result.output)
        expect(saved.path).toBe("memory/2026-11-18.md")
        expect(captured.requests[0]?.patterns).toEqual([path.join(profile.directory, saved.path)])
        expect(yield* Effect.promise(() => fs.readFile(path.join(profile.directory, saved.path), "utf8"))).toContain(
          "We finished the garden bench.",
        )
        expect(
          yield* Effect.promise(() => Bun.file(path.join(profile.directory, "memory", "2026-11-19.md")).exists()),
        ).toBe(false)
      }),
    ),
  )

  it.live("search checks its actual source files and returns no content when one is denied", () =>
    withCompanion((profile, chat) =>
      Effect.gen(function* () {
        const companions = yield* Companion.Service
        const sources = yield* companions.sources(profile.id)
        const secret = path.join(profile.directory, "memory", "2026-03-09.md")
        const captured = permissions(chat.id, [{ permission: "read", pattern: secret, action: "deny" }])
        const exit = yield* run({ action: "search", query: "garden" }, captured.context).pipe(Effect.exit)
        expect(failure(exit)).toBeInstanceOf(Permission.DeniedError)
        const checked = captured.requests.flatMap((request) => request.patterns)
        expect(checked).toContain(secret)
        expect(
          checked.every((target) => sources.some((source) => path.join(profile.directory, source) === target)),
        ).toBe(true)
        expect(checked.some((target) => target.includes("*"))).toBe(false)
      }),
    ),
  )

  it.live("search does not read a new source introduced after its permission snapshot", () =>
    withCompanion((profile, chat) =>
      Effect.gen(function* () {
        const captured = permissions(chat.id)
        const lateFile = path.join(profile.directory, "memory", "2026-11-19.md")
        const result = yield* run(
          { action: "search", query: "garden" },
          {
            ...captured.context,
            ask: (request) =>
              captured.context
                .ask(request)
                .pipe(Effect.andThen(Effect.promise(() => fs.writeFile(lateFile, "garden UNAPPROVED_LATE_SOURCE")))),
          },
        )
        expect(result.output).toContain("blue gate")
        expect(result.output).not.toContain("UNAPPROVED_LATE_SOURCE")
        expect(captured.requests.flatMap((request) => request.patterns)).not.toContain(lateFile)
      }),
    ),
  )

  it.live("rejects Code and child sessions before asking for any personal-memory permission", () =>
    withCompanion((_profile, chat) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const code = yield* sessions.create({ mode: "code" })
        const child = yield* sessions.create({ parentID: chat.id })
        yield* Effect.gen(function* () {
          for (const session of [code, child]) {
            const captured = permissions(session.id)
            for (const args of [
              { action: "read" as const, path: "MEMORY.md" },
              { action: "search" as const, query: "garden" },
              { action: "remember" as const, text: "An unrelated session must not save this." },
            ]) {
              const exit = yield* run(args, captured.context).pipe(Effect.exit)
              expect(String(failure(exit))).toContain("bound main Chat session")
            }
            expect(captured.requests).toEqual([])
          }
        }).pipe(Effect.ensuring(sessions.remove(code.id).pipe(Effect.ignore)))
      }),
    ),
  )
})
