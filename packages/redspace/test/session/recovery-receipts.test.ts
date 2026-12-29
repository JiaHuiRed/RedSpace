import { expect } from "bun:test"
import { Effect } from "effect"
import path from "node:path"
import { bindAccess, computerTools } from "@/computer-use/tools"
import { OperationError } from "@/computer-use/verification"
import { ModelID, ProviderID } from "@/provider/schema"
import * as Recovery from "@/session/recovery"
import { MessageID, PartID } from "@/session/schema"
import { markIslandRows } from "@/session/branch"
import * as Guard from "@/session/tool-failure-guard"
import { Session } from "@/session/session"
import type { Tool } from "@/tool/tool"
import { testEffect } from "../lib/effect"

const it = testEffect(Session.defaultLayer)

const begin = Effect.gen(function* () {
  const sessions = yield* Session.Service
  const session = yield* sessions.create({ mode: "code" })
  yield* Effect.addFinalizer(() => sessions.remove(session.id).pipe(Effect.ignore))
  const user = yield* sessions.updateMessage({
    id: MessageID.ascending(),
    sessionID: session.id,
    role: "user",
    agent: "build",
    model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
    time: { created: Date.now() },
  })
  return Recovery.start(session, user.id)!
})

const resume = (run: Recovery.Run) => {
  Recovery.release(run)
  return Recovery.decide(run.session_id, { version: run.version, action: "resume" }, () => true)
}

it.instance("unclaimed queue and steer input do not hide recovery, but delivered input supersedes it", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const run = yield* begin
    const sessionID = run.session_id
    Recovery.release(run)
    for (const delivery of ["queued", "pending_steer", "delivered"] as const) {
      yield* sessions.appendMessage({
        id: MessageID.ascending(),
        sessionID,
        role: "user",
        agent: "build",
        model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
        time: { created: Date.now() + 1 },
        delivery,
      })
      expect(Recovery.view(sessionID)?.version).toBe(delivery === "delivered" ? undefined : run.version)
    }
    expect((yield* Effect.promise(() => resume(run))).result).toBe("stale")
  }),
)

it.instance("recovery follows the claimed queue edge even when its creation time predates its predecessor", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const run = yield* begin
    const sessionID = run.session_id
    const user = yield* sessions.appendMessage({
      id: MessageID.ascending(),
      sessionID,
      role: "user",
      agent: "build",
      model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
      time: { created: 1 },
      delivery: "queued",
    })
    const claim = yield* sessions.claimQueuedMessage(sessionID)
    expect(claim?.id).toBe(user.id)
    const next = Recovery.start(yield* sessions.get(sessionID), user.id, run)!
    yield* sessions.releaseQueuedMessage(claim!)
    const resumed = yield* Effect.promise(() => resume(next))
    expect(resumed.result).toBe("resuming")
    if (resumed.result !== "resuming") return
    yield* sessions.cancelQueuedMessage({ sessionID, messageID: user.id })
    expect(Recovery.resumeTarget(resumed.run)).toBeUndefined()
  }),
)

it.instance("the last write inside the lock wins over callback order; replay compares pre- and post-format bytes", () =>
  Effect.gen(function* () {
    const run = yield* begin
    const file = path.join(run.directory, "sample.txt")
    const plan = (r: Recovery.Run) => Recovery.plan(r, r.user_id, "write", "write")
    const second = plan(run)
    const first = plan(run)
    yield* Effect.promise(async () => {
      first.writing(file, null, "initial")
      await Bun.write(file, "initial")
      await first.written(false)
      first.settle({})
      second.writing(file, "initial", "final ")
      await Bun.write(file, "final\n")
      await second.written(true)
      second.settle({})
      const claim = await resume(run)
      expect(claim.result).toBe("resuming")
      if (claim.result !== "resuming") return
      for (const content of ["initial", "final ", "final\n"])
        expect(() => plan(claim.run).writing(file, "final\n", content)).toThrow("already verified")
      const update = plan(claim.run)
      update.writing(file, "final\n", "next")
      await Bun.write(file, "next")
      await update.written(false)
      expect((await resume(claim.run)).result).toBe("resuming")
    })
  }),
)

it.instance("a permission refusal is distinct from a still-running external command", () =>
  Effect.gen(function* () {
    const run = yield* begin
    const refused = Recovery.plan(run, run.user_id, "write", "write")
    refused.dispatch()
    refused.denied()
    refused.fail()
    const upcoming = Promise.withResolvers<Tool.BackgroundShellReceipt>()
    const spawned = Recovery.plan(run, run.user_id, "shell")
    spawned.dispatch()
    spawned.trackBackgroundShell(upcoming.promise)
    spawned.settle({ metadata: { exit: null } })
    Recovery.release(run)
    expect(Recovery.view(run.session_id)?.items.map((item) => item.state)).toEqual(["uncertain", "blocked"])
    expect((yield* Effect.promise(() => resume(run))).result).toBe("unverified")
    upcoming.resolve({ exit: 0, stopped: false })
    yield* Effect.promise(() => upcoming.promise)
    expect(Recovery.view(run.session_id)?.items.map((item) => item.state)).toEqual(["completed", "blocked"])
    expect((yield* Effect.promise(() => resume(run))).result).toBe("resuming")
  }),
)

const failDesktop = Effect.fnUntraced(function* (run: Recovery.Run, tool: Tool.Def, input: unknown) {
  const checkpoint = Recovery.plan(run, run.user_id, tool.id, tool.builtinExecution?.kind)
  checkpoint.dispatch()
  const exit = yield* Effect.exit(
    tool.execute(input, {
      sessionID: run.session_id,
      messageID: run.user_id,
      agent: "build",
      messages: [],
      abort: new AbortController().signal,
      checkpoint,
      ask: () => Effect.void,
      metadata: () => Effect.void,
    }),
  )
  expect(exit._tag).toBe("Failure")
  checkpoint.fail()
})

it.instance("only built-in status and observation are serial reads without desktop input", () =>
  Effect.gen(function* () {
    const run = yield* begin
    const requests: unknown[] = []
    const unbind = bindAccess(
      () => ({
        mode: "redmind",
        valid: () => {
          throw new Error("Status unavailable")
        },
        run: async (_, request) => {
          requests.push(request)
          throw new Error("Capture unavailable")
        },
      }),
      () => "redmind",
    )
    const tools = computerTools(run.session_id, run.user_id, "build", true, () => true)
    unbind()
    for (const tool of tools) {
      if (tool.id === "computer_observe" || tool.id === "computer_status") {
        expect(tool.builtinExecution).toEqual({ kind: "read", parallel: false })
        yield* failDesktop(run, tool, {})
      } else expect(tool.builtinExecution).toBeUndefined()
    }
    expect(requests).toEqual([undefined])
    Recovery.release(run)
    expect(Recovery.view(run.session_id)).toMatchObject({ failed: 2, uncertain: 0 })
    expect((yield* Effect.promise(() => resume(run))).result).toBe("resuming")

    // An untrusted tool with the same display name has no built-in execution metadata.
    const other = yield* begin
    const external = Recovery.plan(other, other.user_id, "computer_observe")
    external.dispatch()
    external.fail()
    expect((yield* Effect.promise(() => resume(other))).result).toBe("unverified")
  }),
)

it.instance("desktop input failures only unblock recovery with explicit evidence that no input was sent", () =>
  Effect.gen(function* () {
    for (const [outcome, dispatch, state] of [
      ["blocked", "not_sent", "blocked"],
      ["cancelled", "not_sent", "blocked"],
      ["cancelled", undefined, "uncertain"],
      ["uncertain", "unconfirmed", "uncertain"],
    ] as const) {
      const run = yield* begin
      const unbind = bindAccess(
        () => ({
          mode: "redmind",
          valid: () => true,
          run: async () => {
            throw new OperationError("interrupted", {
              version: 1,
              action: "type",
              mode: "redmind",
              outcome,
              dispatch,
              approval: "none",
              elapsedMs: 1,
              samples: 0,
              bytes: 0,
            })
          },
        }),
        () => "redmind",
      )
      const tools = computerTools(run.session_id, run.user_id, "build", true, () => true)
      unbind()
      const tool = tools.find((item) => item.id === "computer_type")!
      const input = { observationID: crypto.randomUUID(), text: "hello", purpose: "Enter greeting" }
      yield* failDesktop(run, tool, input)
      Recovery.release(run)
      expect(Recovery.view(run.session_id)?.items[0].state).toBe(state)
      expect((yield* Effect.promise(() => resume(run))).result).toBe(state === "blocked" ? "resuming" : "unverified")
    }
  }),
)

it.instance("only actual progress in the attached branch clears the target's failure budget", () =>
  Effect.gen(function* () {
    const run = yield* begin
    const sessions = yield* Session.Service
    const sessionID = run.session_id
    const parentID = run.user_id
    const input = { filePath: "report.txt" }
    const key = Guard.target("read", input, run.directory)
    const coreSignature = Guard.coreSignature("read", "not found")
    const failureGuard = { coreSignature, inputSignature: Guard.inputSignature("read", input), count: 1 }
    const step = () =>
      sessions.updateMessage({
        id: MessageID.ascending(),
        sessionID,
        parentID,
        role: "assistant",
        mode: "build",
        agent: "build",
        path: { cwd: run.directory, root: run.directory },
        time: { created: Date.now() },
        modelID: ModelID.make("test"),
        providerID: ProviderID.make("test"),
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0, miss: 0 } },
      })
    for (const status of ["error", "blocked", "completed"] as const) {
      const info = yield* step()
      const time = { start: 1, end: 2 }
      yield* sessions.updatePart({
        id: PartID.ascending(),
        sessionID,
        messageID: info.id,
        callID: info.id,
        type: "tool",
        tool: "read",
        state:
          status === "error"
            ? { status, input, time, error: "not found", metadata: { failureGuard } }
            : {
                status: "completed",
                input,
                time,
                title: "read",
                output: "",
                metadata: { blocked: status === "blocked" },
              },
      })
      if (status === "completed") {
        const scope = { sessionID, parentID, messageID: (yield* step()).id }
        expect(Guard.history(scope).count(key, coreSignature)).toBe(0)
        markIslandRows([{ info }])
        expect(Guard.history(scope).count(key, coreSignature)).toBe(1)
      }
    }
  }),
)

it.instance("desktop and program results distinguish a refusal from an unknown effect", () =>
  Effect.gen(function* () {
    const run = yield* begin
    const ids: MessageID[] = []
    for (const [tool, metadata] of [
      ["computer_key", { computer: { outcome: "blocked" } }],
      ["computer_click", { computer: { outcome: "cancelled" } }],
      ["computer_scroll", { computer: { outcome: "boundary" } }],
      ["computer_click", { computer: { outcome: "verified" } }],
      ["computer_click", { computer: { outcome: "changed" } }],
      ["computer_click", { computer: { outcome: "uncertain" } }],
      ["computer_type", { computer: { outcome: "unchanged" } }],
      ["run_code", { timedOut: true }],
      ["run_code", { unavailable: true }],
      ["shell", { exit: null }],
      ["mcp", { isError: true }],
    ] as const) {
      const id = MessageID.ascending()
      ids.push(id)
      const action = Recovery.plan(run, id, tool)
      action.dispatch()
      action.settle({ metadata })
    }
    Recovery.release(run)
    const view = Recovery.view(run.session_id)!
    expect(ids.map((id) => view.items.find((x) => x.messageID === id)?.state)).toEqual([
      "blocked",
      "blocked",
      "blocked",
      "completed",
      "uncertain",
      "uncertain",
      "uncertain",
      "uncertain",
      "blocked",
      "uncertain",
      "uncertain",
    ])
    expect((yield* Effect.promise(() => resume(run))).result).toBe("unverified")
  }),
)
