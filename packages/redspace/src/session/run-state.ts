import { expired, RunOwner } from "./run-owner"
import { InstanceState } from "@/effect/instance-state"
import { Runner } from "@/effect/runner"
import { createKeyedLock } from "@/util/keyed-lock"
import { BackgroundJob } from "@/background/job"
import { Cause, Effect, Latch, Layer, Scope, Context, Schema, PubSub, Stream } from "effect"
import * as Session from "./session"
import { MessageV2 } from "./message-v2"
import { SessionID } from "./schema"
import type { Turn } from "./turn"
import { SessionStatus } from "./status"

export interface Interface {
  readonly recordExit: (exit: Turn.Exit) => Effect.Effect<void>
  readonly exits: Effect.Effect<Stream.Stream<Turn.Exit>, never, Scope.Scope>
  readonly isBusy: (sessionID: SessionID) => Effect.Effect<boolean>
  readonly assertNotBusy: (sessionID: SessionID) => Effect.Effect<void, Session.BusyError>
  readonly cancel: (sessionID: SessionID, scope?: "turn" | "session") => Effect.Effect<void>
  readonly ensureRunning: (
    sessionID: SessionID,
    onInterrupt: Effect.Effect<MessageV2.WithParts>,
    work: Effect.Effect<MessageV2.WithParts>,
    onCancelled?: Effect.Effect<void>,
  ) => Effect.Effect<MessageV2.WithParts>
  readonly scheduleCompaction: <E>(
    sessionID: SessionID,
    prepare: Effect.Effect<CompactionWork, E>,
    loop: Effect.Effect<unknown>,
  ) => Effect.Effect<void, E>
  readonly runScheduledCompaction: (sessionID: SessionID) => Effect.Effect<CompactionResult | undefined>
  readonly markStopped: (sessionID: SessionID) => Effect.Effect<void>
  readonly startShell: (
    sessionID: SessionID,
    onInterrupt: Effect.Effect<MessageV2.WithParts>,
    work: Effect.Effect<MessageV2.WithParts>,
    ready?: Latch.Latch,
  ) => Effect.Effect<MessageV2.WithParts, Session.BusyError>
}

export class Service extends Context.Service<Service, Interface>()("@redcode/SessionRunState") {}

type RunnerFrame = { turnParents: Set<string>; runner: Runner.Runner<MessageV2.WithParts>; cancelled: boolean; exit?: Turn.Exit }
type CompactionResult = "continue" | "stop"
type CompactionWork = { run: Effect.Effect<CompactionResult>; clearAdmission: Effect.Effect<void> }
type CompactionJob = CompactionWork & { phase: "queued" | "running" | "settling" }

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const background = yield* BackgroundJob.Service
    const status = yield* SessionStatus.Service

    const state = yield* InstanceState.make(
      Effect.fn("SessionRunState.state")(function* () {
        const scope = yield* Scope.Scope
        const runners = new Map<SessionID, RunnerFrame>()
        const exits = yield* PubSub.sliding<Turn.Exit>(256)
        yield* Effect.addFinalizer(
          Effect.fnUntraced(function* () {
            for (const frame of runners.values()) frame.cancelled = true
            yield* Effect.forEach(runners.values(), (frame) => frame.runner.cancel, {
              concurrency: "unbounded",
              discard: true,
            })
            runners.clear()
            yield* PubSub.shutdown(exits)
          }),
        )
        return {
          runners,
          exits,
          scope,
          compactions: new Map<SessionID, CompactionJob>(),
          compactionAdmission: createKeyedLock<SessionID>("SessionRunState.compactionAdmission.wait"),
        }
      }),
    )

    // Publish once, after the owning runner is idle. Joining callers and shells never synthesize a turn.
    const recordExit = Effect.fn("SessionRunState.recordExit")(function* (exit: Turn.Exit) {
      const data = yield* InstanceState.get(state)
      const frame = data.runners.get(exit.sessionID)
      const owner = yield* RunOwner
      if (frame && (!owner || (owner.sessionID === exit.sessionID && owner.current())) && frame.exit?.reason !== "cancelled") frame.exit = exit
    })
    const exits = Effect.gen(function* () {
      const data = yield* InstanceState.get(state)
      return Stream.fromSubscription(yield* PubSub.subscribe(data.exits))
    })

    const runner = Effect.fn("SessionRunState.runner")(function* (
      sessionID: SessionID,
      onInterrupt: Effect.Effect<MessageV2.WithParts>,
    ) {
      const data = yield* InstanceState.get(state)
      const existing = data.runners.get(sessionID)
      // Runner.cancel releases its slot before waiting for the old fiber's
      // finalizers. A new run in this interval must not inherit its owner.
      if (existing && (!existing.cancelled || existing.runner.busy)) return existing
      const next = Runner.make<MessageV2.WithParts>(data.scope, {
        onIdle: Effect.gen(function* () {
          if (data.runners.get(sessionID) !== frame) return
          data.runners.delete(sessionID)
          yield* status.set(sessionID, { type: "idle" }).pipe(
            Effect.provideService(RunOwner, { sessionID, current: () => !data.runners.has(sessionID) }),
          )
          if (frame.exit) yield* PubSub.publish(data.exits, frame.exit)
        }),
        onBusy: status.set(sessionID, { type: "busy" }),
        onInterrupt,
      })
      const frame: RunnerFrame = { turnParents: new Set(), runner: next, cancelled: false }
      data.runners.set(sessionID, frame)
      return frame
    })

    // 261031 Red busy 判定查询：提交方用它决定忙碌引导是否落 pending_steer（待消费形态）。
    const isBusy = Effect.fn("SessionRunState.isBusy")(function* (sessionID: SessionID) {
      const data = yield* InstanceState.get(state)
      return data.runners.get(sessionID)?.runner.busy ?? false
    })

    const assertNotBusy = Effect.fn("SessionRunState.assertNotBusy")(function* (sessionID: SessionID) {
      const data = yield* InstanceState.get(state)
      const existing = data.runners.get(sessionID)
      if (existing?.runner.busy) yield* busyError(sessionID)
    })

    const finishCompaction = Effect.fnUntraced(function* (
      jobs: Map<SessionID, CompactionJob>,
      sessionID: SessionID,
      job: CompactionJob,
    ) {
      if (job.phase === "settling") return
      job.phase = "settling"
      yield* job.clearAdmission.pipe(Effect.ensuring(Effect.sync(() => jobs.delete(sessionID))))
    })

    const scheduleCompaction = Effect.fn("SessionRunState.scheduleCompaction")(function* <E>(
      sessionID: SessionID,
      prepare: Effect.Effect<CompactionWork, E>,
      loop: Effect.Effect<unknown>,
    ) {
      const data = yield* InstanceState.get(state)
      yield* data.compactionAdmission.withLock(sessionID)(
        Effect.gen(function* () {
          if (data.compactions.has(sessionID)) return
          const job: CompactionJob = { ...(yield* prepare), phase: "queued" }
          data.compactions.set(sessionID, job)
          // 261124 Red Joining an existing runner does not schedule work. If it exits
          // before claiming the job, start the next runner; never retry a claimed summary.
          // docs/notes/implemented/feature/2026-10-10-native-compaction.md
          yield* Effect.gen(function* () {
            while (job.phase === "queued") yield* loop
          }).pipe(
            Effect.ignoreCause,
            Effect.ensuring(
              Effect.suspend(() =>
                job.phase === "queued" ? finishCompaction(data.compactions, sessionID, job) : Effect.void,
              ),
            ),
            Effect.interruptible,
            Effect.forkIn(data.scope, { startImmediately: true }),
          )
        }).pipe(Effect.uninterruptible),
      )
    })

    const runScheduledCompaction = Effect.fn("SessionRunState.runScheduledCompaction")(function* (sessionID: SessionID) {
      if (expired(yield* RunOwner, sessionID)) return
      const data = yield* InstanceState.get(state)
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.suspend(() => {
          const job = data.compactions.get(sessionID)
          if (job?.phase !== "queued") return Effect.succeed(undefined)
          job.phase = "running"
          return restore(job.run).pipe(Effect.ensuring(finishCompaction(data.compactions, sessionID, job)))
        }),
      )
    })

    // 261107 Red 取消必须落到执行层：后台 job 只是等 Deferred 的外壳，真正的模型循环
    // fork 在 runner scope 里，中断 job 带不走它。job id 即会话 id，按 id 逐个停 runner，
    // 面板上的「已取消」才等于执行真的停下（261107 实测：cancelled 后子会话仍在写文件）。
    const stopRunner = Effect.fnUntraced(function* (runners: Map<SessionID, RunnerFrame>, sessionID: SessionID) {
      const existing = runners.get(sessionID)
      if (existing?.runner.busy) {
        existing.cancelled = true
        existing.exit = { sessionID, reason: "cancelled" }
      }
      if (!existing || !existing.runner.busy) {
        yield* status.set(sessionID, { type: "idle" })
        return
      }
      yield* existing.runner.cancel
    })

    const cancel = Effect.fn("SessionRunState.cancel")(function* (sessionID: SessionID, scope: "turn" | "session" = "session") {
      const owner = yield* RunOwner
      if (expired(owner, sessionID)) return
      const data = yield* InstanceState.get(state)
      const root = data.runners.get(sessionID)
      const stop = Effect.fnUntraced(function* (id: SessionID, current: () => boolean) {
        if (!current()) return
        const job = data.compactions.get(id)
        if (job?.phase === "queued") yield* finishCompaction(data.compactions, id, job).pipe(Effect.uninterruptible)
        if (current()) yield* stopRunner(data.runners, id)
      })
      // Keep the captured generation through runner cleanup. The root can also
      // occur in its own job tree; stopping it twice can kill its replacement.
      yield* background.cancelTree(
        sessionID,
        (id, current) => id !== sessionID && Schema.is(SessionID)(id) ? stop(id, current) : Effect.void,
        scope === "turn" ? new Set(root?.turnParents) : undefined,
      )
      yield* stop(sessionID, () => data.runners.get(sessionID) === root && !expired(owner, sessionID))
    })

    const ensureRunning = Effect.fn("SessionRunState.ensureRunning")(function* (
      sessionID: SessionID,
      onInterrupt: Effect.Effect<MessageV2.WithParts>,
      work: Effect.Effect<MessageV2.WithParts>,
      onCancelled?: Effect.Effect<void>,
    ) {
      const frame = yield* runner(sessionID, onInterrupt)
      const data = yield* InstanceState.get(state)
      const result = yield* frame.runner.ensureRunning(work.pipe(
        Effect.provideService(RunOwner, { sessionID, current: () => data.runners.get(sessionID) === frame, turnParents: frame.turnParents }),
        Effect.onError((cause) => Effect.sync(() => {
          frame.exit = { sessionID, reason: Cause.hasInterruptsOnly(cause) ? "cancelled" : "runner_error" }
        })),
      ))
      if (frame.cancelled && onCancelled) yield* onCancelled
      return result
    })

    const markStopped = Effect.fn("SessionRunState.markStopped")(function* (sessionID: SessionID) {
      const data = yield* InstanceState.get(state)
      const frame = data.runners.get(sessionID)
      if (frame?.runner.busy && !expired(yield* RunOwner, sessionID)) frame.cancelled = true
    })

    const startShell = Effect.fn("SessionRunState.startShell")(function* (
      sessionID: SessionID,
      onInterrupt: Effect.Effect<MessageV2.WithParts>,
      work: Effect.Effect<MessageV2.WithParts>,
      ready?: Latch.Latch,
    ) {
      const frame = yield* runner(sessionID, onInterrupt)
      const data = yield* InstanceState.get(state)
      const owned = work.pipe(Effect.provideService(RunOwner, { sessionID, current: () => data.runners.get(sessionID) === frame }))
      return yield* frame.runner
        .startShell(owned, ready)
        .pipe(Effect.catchTag("RunnerBusy", () => Effect.fail(busyError(sessionID))))
    })

    return Service.of({
      recordExit,
      exits,
      isBusy,
      assertNotBusy,
      cancel,
      ensureRunning,
      scheduleCompaction,
      runScheduledCompaction,
      markStopped,
      startShell,
    })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(BackgroundJob.defaultLayer),
  Layer.provide(SessionStatus.defaultLayer),
)

function busyError(sessionID: SessionID) {
  return new Session.BusyError({ sessionID })
}

export * as SessionRunState from "./run-state"
