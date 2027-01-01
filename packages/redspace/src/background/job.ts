import { isRecord } from "@/util/record"
import { InstanceState } from "@/effect/instance-state"
import { Identifier } from "@/id/id"
import { BackgroundStore } from "@/background/store"
import { Cause, Clock, Context, Deferred, Effect, Fiber, Layer, Scope, ScopedCache, SynchronizedRef } from "effect"

export type Status = "running" | "completed" | "error" | "cancelled"

export type Info = {
  id: string
  type: string
  title?: string
  status: Status
  started_at: number
  completed_at?: number
  output?: string
  error?: string
  metadata?: Record<string, unknown>
}

// Only the diagnostic and lookup metadata belong in the persistent job list.
export class FailureWithOutput extends Error {
  constructor(message: string, readonly output: string, readonly metadata: Record<string, unknown>) {
    super(message)
  }
}

type Active = {
  info: Info
  done: Deferred.Deferred<Info>
  fiber?: Fiber.Fiber<void, unknown>
}

type State = {
  jobs: SynchronizedRef.SynchronizedRef<Map<string, Active>>
  scope: Scope.Scope
  store: string
  directory: string
}

type FinishResult = {
  info?: Info
  done?: Deferred.Deferred<Info>
}

export type StartInput = {
  id?: string
  type: string
  title?: string
  metadata?: Record<string, unknown>
  run: Effect.Effect<string, unknown>
  onStart?: (done: Effect.Effect<Info>) => void
}

export type WaitInput = {
  id: string
  timeout?: number
}

export type WaitResult = {
  info?: Info
  timedOut: boolean
}

export interface Interface {
  readonly runtimeStats: Effect.Effect<{ running: number; tasks: number }>
  readonly list: () => Effect.Effect<Info[]>
  readonly get: (id: string) => Effect.Effect<Info | undefined>
  readonly updateMetadata: (id: string, patch: Record<string, unknown>) => Effect.Effect<void>
  readonly start: (input: StartInput) => Effect.Effect<Info>
  readonly wait: (input: WaitInput) => Effect.Effect<WaitResult>
  readonly cancel: (id: string) => Effect.Effect<Info | undefined>
  readonly cancelTree: (
    id: string,
    stop?: (id: string, current: () => boolean) => Effect.Effect<void>,
    turnParents?: ReadonlySet<string>,
  ) => Effect.Effect<string[]>
}

export class Service extends Context.Service<Service, Interface>()("@redcode/BackgroundJob") {}

function snapshot(job: Active): Info {
  return {
    ...job.info,
    ...(job.info.metadata ? { metadata: { ...job.info.metadata } } : {}),
  }
}

function errorText(error: unknown) {
  if (error instanceof Error) return error.message
  return String(error)
}

// 260909 Red 完成态任务保留 30 分钟 / 全程至多 50 条，起任务时顺带回收——output 是
// 子代理的完整输出文本（可达数 MB），此前 jobs Map 只进不出，长驻 sidecar 进程里
// 每个后台任务永久滞留一份全文。运行中的任务永不触碰；已持有 done Deferred 引用的
// waiter 不受回收影响（对象按引用存活）。
const FINISHED_TTL_MS = 30 * 60 * 1000
const FINISHED_MAX = 50

// SessionRunState.cancel also cancels jobs for direct session stops. When
// invoked to stop a runner from a captured tree it must not start a second
// traversal, which could select a newer generation.
const StoppingRunner = Context.Reference<string | undefined>("redspace/StoppingRunner", {
  defaultValue: () => undefined,
})

function prune(jobs: Map<string, Active>, now: number): Map<string, Active> {
  const next = new Map(jobs)
  const finished: Array<{ id: string; at: number }> = []
  for (const [id, job] of next) {
    if (job.info.status === "running") continue
    const at = job.info.completed_at ?? job.info.started_at
    if (now - at > FINISHED_TTL_MS) {
      next.delete(id)
      continue
    }
    finished.push({ id, at })
  }
  if (finished.length > FINISHED_MAX) {
    finished
      .sort((a, b) => a.at - b.at)
      .slice(0, finished.length - FINISHED_MAX)
      .forEach(({ id }) => next.delete(id))
  }
  return next
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const state = yield* InstanceState.make<State>(
      Effect.fn("BackgroundJob.state")(function* (ctx) {
        // 261104 Red 启动时把上次落盘的任务读回来：running 的按「未正常结束」归位成 error，
        // 否则面板会显示永远在跑、取消也打不到的幽灵任务。
        const store = yield* BackgroundStore.directory
        const snapshot = yield* BackgroundStore.read(store, ctx.directory)
        const restored = new Map<string, Active>()
        for (const info of BackgroundStore.hydrate(snapshot)) {
          const done = yield* Deferred.make<Info>()
          yield* Deferred.succeed(done, info).pipe(Effect.ignore)
          restored.set(info.id, { info, done })
        }
        return {
          jobs: yield* SynchronizedRef.make(restored),
          scope: yield* Scope.Scope,
          store,
          directory: ctx.directory,
        }
      }),
    )

    const persist = Effect.fn("BackgroundJob.persist")(function* () {
      const s = yield* InstanceState.get(state)
      const infos = Array.from((yield* SynchronizedRef.get(s.jobs)).values()).map(snapshot)
      yield* BackgroundStore.write(s.store, s.directory, infos)
    })

    const finish = Effect.fn("BackgroundJob.finish")(function* (
      id: string,
      generation: Active["done"],
      status: Exclude<Status, "running">,
      data?: Pick<Info, "output" | "error" | "metadata">,
    ) {
      const completed_at = yield* Clock.currentTimeMillis
      const result = yield* SynchronizedRef.modify(
        (yield* InstanceState.get(state)).jobs,
        (jobs): readonly [FinishResult, Map<string, Active>] => {
          const job = jobs.get(id)
          if (job?.done !== generation) return [{}, jobs]
          if (job.info.status !== "running") return [{ info: snapshot(job) }, jobs]
          const next = {
            ...job,
            fiber: undefined,
            info: {
              ...job.info,
              status,
              completed_at,
              ...(data?.output !== undefined ? { output: data.output } : {}),
              ...(data?.error !== undefined ? { error: data.error } : {}),
              ...(data?.metadata ? { metadata: { ...job.info.metadata, ...data.metadata } } : {}),
            },
          }
          // 260909 Red 完成态在 finish 侧也裁一次：只靠 start 侧裁会稳定超出 1 条。
          // 注意先把完成态放进 Map 再 prune——先裁后 set 等于没裁
          return [{ info: snapshot(next), done: job.done }, prune(new Map(jobs).set(id, next), completed_at)]
        },
      )
      // 先落盘再唤醒 waiter：测试和界面上「看到完成」时，下一次启动也该能看到这一条。
      if (result.info) yield* persist()
      if (result.info && result.done) yield* Deferred.succeed(result.done, result.info).pipe(Effect.ignore)
      return result.info
    })

    const runtimeStats = Effect.gen(function* () {
      const stats = { running: 0, tasks: 0 }
      for (const s of yield* ScopedCache.values(state.cache)) {
        const jobs = yield* SynchronizedRef.get(s.jobs)
        for (const { info } of jobs.values()) {
          if (info.status !== "running") continue
          stats.running++
          if (info.type === "task") stats.tasks++
        }
      }
      return stats
    })

    const list: Interface["list"] = Effect.fn("BackgroundJob.list")(function* () {
      return Array.from((yield* SynchronizedRef.get((yield* InstanceState.get(state)).jobs)).values())
        .map(snapshot)
        .toSorted((a, b) => a.started_at - b.started_at)
    })

    const get: Interface["get"] = Effect.fn("BackgroundJob.get")(function* (id) {
      const job = (yield* SynchronizedRef.get((yield* InstanceState.get(state)).jobs)).get(id)
      if (!job) return
      return snapshot(job)
    })

    const start: Interface["start"] = Effect.fn("BackgroundJob.start")(function* (input) {
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const s = yield* InstanceState.get(state)
          const id = input.id ?? Identifier.ascending("job")
          const started_at = yield* Clock.currentTimeMillis
          const done = yield* Deferred.make<Info>()
          const started = yield* SynchronizedRef.modifyEffect(
            s.jobs,
            Effect.fnUntraced(function* (jobs) {
              const existing = jobs.get(id)
              if (existing?.info.status === "running") return [snapshot(existing), jobs] as const
              const fiber = yield* restore(input.run).pipe(
                Effect.matchCauseEffect({
                  onSuccess: (output) => finish(id, done, "completed", { output }),
                  onFailure: (cause) => {
                    const error = Cause.squash(cause)
                    return finish(id, done, Cause.hasInterruptsOnly(cause) ? "cancelled" : "error", {
                      error: errorText(error),
                      ...(error instanceof FailureWithOutput ? { output: error.output, metadata: error.metadata } : {}),
                    })
                  },
                }),
                Effect.asVoid,
                Effect.forkIn(s.scope, { startImmediately: true }),
              )
              const job = {
                info: {
                  id,
                  type: input.type,
                  title: input.title,
                  status: "running" as const,
                  started_at,
                  metadata: input.metadata,
                },
                done,
                fiber,
              }
              input.onStart?.(Deferred.await(done))
              return [snapshot(job), prune(jobs, started_at).set(id, job)] as const
            }),
          )
          yield* persist()
          return started
        }),
      )
    })

    const updateMetadata: Interface["updateMetadata"] = Effect.fn("BackgroundJob.updateMetadata")(function* (id, patch) {
      const { jobs } = yield* InstanceState.get(state)
      yield* SynchronizedRef.update(jobs, (current) => {
        const job = current.get(id)
        if (!job || job.info.status !== "running") return current
        return new Map(current).set(id, { ...job, info: { ...job.info, metadata: { ...job.info.metadata, ...patch } } })
      })
      yield* persist()
    })

    const wait: Interface["wait"] = Effect.fn("BackgroundJob.wait")(function* (input) {
      const job = (yield* SynchronizedRef.get((yield* InstanceState.get(state)).jobs)).get(input.id)
      if (!job) return { timedOut: false }
      // 261104 Red 不能按 status 提前返回：finish 是先改状态、后落盘、最后唤醒 done，
      // 提前返回会让调用方在文件还是 running 时就读到「已完成」。done 一律已决，
      // 已完成的任务 await 它是即时返回。
      if (input.timeout === undefined) return { info: yield* Deferred.await(job.done), timedOut: false }
      if (input.timeout <= 0) return { info: snapshot(job), timedOut: true }
      const info = yield* Deferred.await(job.done).pipe(Effect.timeoutOption(input.timeout))
      if (info._tag === "Some") return { info: info.value, timedOut: false }
      return { info: snapshot(job), timedOut: true }
    })

    const cancelJob = Effect.fnUntraced(function* (job: Active | undefined) {
      if (!job) return
      if (job.info.status !== "running") return snapshot(job)
      if (job.fiber) {
        yield* Fiber.interrupt(job.fiber).pipe(Effect.ignore)
        yield* Fiber.await(job.fiber).pipe(Effect.ignore)
      }
      return yield* finish(job.info.id, job.done, "cancelled")
    })

    const cancel: Interface["cancel"] = Effect.fn("BackgroundJob.cancel")(function* (id) {
      return yield* cancelJob((yield* SynchronizedRef.get((yield* InstanceState.get(state)).jobs)).get(id))
    })

    const cancelTree: Interface["cancelTree"] = Effect.fn("BackgroundJob.cancelTree")(function* (id, stop, turnParents) {
      if ((yield* StoppingRunner) === id) return []
      const { jobs } = yield* InstanceState.get(state)
      // Capture generations, not IDs or wall-clock times. A sibling may be
      // cleaning up after another job has already restarted under the same ID.
      const snapshot = yield* SynchronizedRef.get(jobs)
      const pending = new Set([id])
      const cancelled = new Map<string, Active>()
      const matches = (job: Info) => {
        if (job.status !== "running") return false
        if (cancelled.has(job.id)) return false
        // Filter only the root edges. Descendants of a selected child belong to
        // that subtree, even though their parent turn IDs are local to the child.
        if (turnParents && job.metadata?.parentSessionId === id) {
          const dispatch = job.metadata.dispatch
          return isRecord(dispatch) && typeof dispatch.parentTurnID === "string" && turnParents.has(dispatch.parentTurnID)
        }
        if (pending.has(job.id)) return true
        if (typeof job.metadata?.sessionId === "string" && pending.has(job.metadata.sessionId)) return true
        return typeof job.metadata?.parentSessionId === "string" && pending.has(job.metadata.parentSessionId)
      }
      let batch = Array.from(snapshot.values()).filter((job) => matches(job.info))
      while (batch.length > 0) {
        for (const job of batch) {
          cancelled.set(job.info.id, job)
          pending.add(job.info.id)
          if (typeof job.info.metadata?.sessionId === "string") pending.add(job.info.metadata.sessionId)
        }
        batch = Array.from(snapshot.values()).filter((job) => matches(job.info))
      }
      yield* Effect.forEach(cancelled.values(), cancelJob, { concurrency: "unbounded", discard: true })
      const ids: string[] = []
      for (const [id, job] of cancelled) {
        const current = () => SynchronizedRef.getUnsafe(jobs).get(id)?.done === job.done
        if (!current()) continue
        ids.push(id)
        if (stop) yield* stop(id, current).pipe(Effect.provideService(StoppingRunner, id))
      }
      return ids
    })

    return Service.of({ runtimeStats, list, get, start, updateMetadata, wait, cancel, cancelTree })
  }),
)

export const defaultLayer = layer

export * as BackgroundJob from "./job"
