import { describe, expect } from "bun:test"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { InstanceRef } from "../../src/effect/instance-ref"
import { registerDisposer } from "../../src/effect/instance-registry"
import { InstanceState } from "../../src/effect/instance-state"
import { InstanceBootstrap } from "../../src/project/bootstrap-service"
import { InstanceStore } from "../../src/project/instance-store"
import { tmpdirScoped } from "../fixture/fixture"
import { awaitWithTimeout, testEffect } from "../lib/effect"

let bootstrapRun: Effect.Effect<void> = Effect.void
const noopBootstrap = Layer.succeed(
  InstanceBootstrap.Service,
  InstanceBootstrap.Service.of({ run: Effect.suspend(() => bootstrapRun) }),
)

const it = testEffect(
  Layer.mergeAll(InstanceStore.defaultLayer, CrossSpawnSpawner.defaultLayer).pipe(Layer.provide(noopBootstrap)),
)

const setBootstrap = (run: Effect.Effect<void>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      bootstrapRun = run
    }),
    () =>
      Effect.sync(() => {
        bootstrapRun = Effect.void
      }),
  )

const registerDisposerScoped = (disposer: (directory: string) => Promise<void>) =>
  Effect.acquireRelease(
    Effect.sync(() => registerDisposer(disposer)),
    (off) => Effect.sync(off),
  )

describe("InstanceStore", () => {
  it.live("loads instance context", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const ctx = yield* store.load({ directory: dir })

      expect(ctx.directory).toBe(dir)
      expect(ctx.worktree).toBe(dir)
    }),
  )

  it.live("runs bootstrap with InstanceRef provided", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      let initializedDirectory: string | undefined

      yield* setBootstrap(
        Effect.gen(function* () {
          initializedDirectory = (yield* InstanceRef)?.directory
        }),
      )
      yield* store.load({ directory: dir })

      expect(initializedDirectory).toBe(dir)
    }),
  )

  it.live("caches loaded instance context by directory", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      let initialized = 0

      yield* setBootstrap(
        Effect.sync(() => {
          initialized++
        }),
      )
      const first = yield* store.load({ directory: dir })
      const second = yield* store.load({ directory: dir })

      expect(second).toBe(first)
      expect(initialized).toBe(1)
    }),
  )

  it.live("a bootstrap can resolve its own instance without waiting on itself", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      yield* setBootstrap(
        Effect.gen(function* () {
          const ctx = yield* store.load({ directory })
          expect(yield* InstanceRef).toBe(ctx)
          expect(yield* store.reload({ directory })).toBe(ctx)
          yield* store.dispose(ctx)
        }),
      )
      const ctx = yield* store.load({ directory })
      expect(yield* store.load({ directory })).toBe(ctx)
    }),
  )

  it.live("dedupes concurrent loads while init is in flight", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      expect(yield* store.runtimeStats).toEqual({ registered: 0 })
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let initialized = 0

      yield* setBootstrap(
        Effect.gen(function* () {
          initialized++
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(release)
        }),
      )
      const first = yield* store.load({ directory: dir }).pipe(Effect.forkScoped)

      yield* Deferred.await(started)

      yield* setBootstrap(
        Effect.sync(() => {
          initialized++
        }),
      )
      const second = yield* store.load({ directory: dir }).pipe(Effect.forkScoped)

      expect(yield* store.runtimeStats).toEqual({ registered: 1 })
      expect(initialized).toBe(1)
      yield* Deferred.succeed(release, undefined)

      const [firstCtx, secondCtx] = yield* Effect.all([Fiber.join(first), Fiber.join(second)])
      expect(secondCtx).toBe(firstCtx)
      expect(initialized).toBe(1)
      expect(yield* store.runtimeStats).toEqual({ registered: 1 })
      yield* store.dispose(firstCtx)
      expect(yield* store.runtimeStats).toEqual({ registered: 0 })
    }),
  )

  it.live("releases partially initialized state before retrying a failed load", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      let created = 0
      let closed = 0
      const state = yield* InstanceState.make(() =>
        Effect.acquireRelease(
          Effect.sync(() => ++created),
          () => Effect.sync(() => ++closed),
        ),
      )

      yield* setBootstrap(InstanceState.get(state).pipe(Effect.andThen(Effect.die(new Error("init failed")))))
      const failed = yield* store.load({ directory: dir }).pipe(Effect.exit)
      expect(Exit.isFailure(failed)).toBe(true)
      expect(closed).toBe(1)

      yield* setBootstrap(InstanceState.get(state).pipe(Effect.asVoid))
      const ctx = yield* store.load({ directory: dir })
      expect(ctx.directory).toBe(dir)
      expect(created).toBe(2)
    }),
  )

  for (const operation of ["load", "reload"] as const) {
    it.live(`${operation} waits for a single disposal of the same directory`, () =>
      Effect.gen(function* () {
        const dir = yield* tmpdirScoped({ git: true })
        const other = yield* tmpdirScoped({ git: true })
        const store = yield* InstanceStore.Service
        const first = yield* store.load({ directory: dir })
        const started = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        let calls = 0
        yield* registerDisposerScoped(async (directory) => {
          if (directory !== dir) return
          calls++
          started.resolve()
          await release.promise
        })
        const close = yield* Effect.forkScoped(store.dispose(first))
        yield* Effect.promise(() => started.promise)
        const closing = yield* store.dispose(first).pipe(Effect.forkScoped({ startImmediately: true }))
        const waiting = yield* store[operation]({ directory: dir }).pipe(Effect.forkScoped({ startImmediately: true }))
        const second = yield* store.load({ directory: other })
        expect(second.directory).toBe(other)
        release.resolve()
        const opened = yield* Fiber.join(waiting)
        yield* Fiber.join(close)
        yield* Fiber.join(closing)
        expect(calls).toBe(1)
        expect(opened).not.toBe(first)
        expect(yield* store.load({ directory: dir })).toBe(opened)
      }),
    )
  }

  it.live("recursive disposal is harmless and a disposer cannot wait on its own replacement", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const first = yield* store.load({ directory: dir })
      const failed: string[] = []
      yield* registerDisposerScoped(async (directory) => {
        if (directory !== dir) return
        await Effect.runPromise(store.dispose(first))
        for (const operation of ["load", "reload"] as const) {
          const result = await Effect.runPromise(store[operation]({ directory }).pipe(Effect.exit))
          if (Exit.isFailure(result)) failed.push(operation)
        }
      })
      yield* awaitWithTimeout(store.dispose(first), "disposer waited for itself")
      expect(failed).toEqual(["load", "reload"])
      expect(yield* store.load({ directory: dir })).not.toBe(first)
    }),
  )

  it.live("reload replaces the cached context", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service

      const first = yield* store.load({ directory: dir })
      const second = yield* store.reload({ directory: dir })
      const cached = yield* store.load({ directory: dir })

      expect(second).not.toBe(first)
      expect(cached).toBe(second)
    }),
  )

  it.live("a reload queued behind a failed bootstrap waits for cleanup exactly once", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let closed = 0
      yield* registerDisposerScoped(async (dir) => {
        if (dir === directory) closed++
      })
      yield* setBootstrap(
        Effect.gen(function* () {
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(release)
          return yield* Effect.die(new Error("init failed"))
        }),
      )
      const first = yield* Effect.forkScoped(store.load({ directory }).pipe(Effect.exit))
      yield* Deferred.await(started)
      yield* setBootstrap(Effect.void)
      const retry = yield* store.reload({ directory }).pipe(Effect.forkScoped({ startImmediately: true }))
      yield* Deferred.succeed(release, undefined)
      expect(Exit.isFailure(yield* Fiber.join(first))).toBe(true)
      const ctx = yield* awaitWithTimeout(Fiber.join(retry), "reload blocked after failed bootstrap")
      expect(closed).toBe(1)
      expect(yield* store.load({ directory })).toBe(ctx)
    }),
  )

  it.live("stale dispose does not delete an in-flight reload", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const reloading = yield* Deferred.make<void>()
      const releaseReload = yield* Deferred.make<void>()
      const disposed: Array<string> = []
      yield* registerDisposerScoped(async (directory) => {
        disposed.push(directory)
      })

      const first = yield* store.load({ directory: dir })
      yield* setBootstrap(
        Effect.gen(function* () {
          yield* Deferred.succeed(reloading, undefined)
          yield* Deferred.await(releaseReload)
        }),
      )
      const reload = yield* store.reload({ directory: dir }).pipe(Effect.forkScoped)

      yield* Deferred.await(reloading)
      const staleDispose = yield* store.dispose(first).pipe(Effect.forkScoped)
      yield* Deferred.succeed(releaseReload, undefined)

      const second = yield* Fiber.join(reload)
      yield* Fiber.join(staleDispose)

      expect(disposed).toEqual([dir])
      expect(yield* store.load({ directory: dir })).toBe(second)
    }),
  )

  it.live("dedupes concurrent disposeAll calls", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const disposing = yield* Deferred.make<void>()
      const releaseDispose = yield* Deferred.make<() => void>()
      const disposed: Array<string> = []
      yield* registerDisposerScoped((directory) => {
        disposed.push(directory)
        Deferred.doneUnsafe(disposing, Effect.void)
        return new Promise<void>((resolve) => {
          Deferred.doneUnsafe(releaseDispose, Effect.succeed(resolve))
        })
      })

      yield* store.load({ directory: dir })
      const first = yield* store.disposeAll().pipe(Effect.forkScoped)
      yield* Deferred.await(disposing)
      const release = yield* Deferred.await(releaseDispose)
      const second = yield* store.disposeAll().pipe(Effect.forkScoped)

      expect(disposed).toEqual([dir])
      yield* Effect.sync(release)
      yield* Effect.all([Fiber.join(first), Fiber.join(second)])
      expect(disposed).toEqual([dir])
    }),
  )

  it.live("re-arms disposeAll after completion", () =>
    Effect.gen(function* () {
      const dir1 = yield* tmpdirScoped({ git: true })
      const dir2 = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const disposed: Array<string> = []
      yield* registerDisposerScoped(async (directory) => {
        disposed.push(directory)
      })

      yield* store.load({ directory: dir1 })
      yield* store.disposeAll()
      expect(disposed).toEqual([dir1])

      yield* store.load({ directory: dir2 })
      yield* store.disposeAll()
      expect(disposed).toEqual([dir1, dir2])
    }),
  )
})
