import { Duration, Effect, Queue } from "effect"
import { GlobalBus } from "@/bus/global"
import { awaitWithTimeout } from "../lib/effect"

// 问题可能由另一个实例登记。先订阅再查列表，事件只唤醒等待者，归属和数量由服务决定。
export function pendingRequests<A, R>(
  event: string,
  list: Effect.Effect<readonly A[], never, R>,
  timeout: Duration.Input,
) {
  return (count: number) => {
    const wait = Effect.gen(function* () {
      const changed = yield* Queue.sliding<void>(1)
      const notify = ({ payload }: { payload: { type: string } }) => {
        if (payload.type === event) Queue.offerUnsafe(changed, undefined)
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => GlobalBus.on("event", notify)),
        () => Effect.sync(() => GlobalBus.off("event", notify)),
      )
      for (;;) {
        const pending = yield* list
        if (pending.length === count) return pending
        yield* Queue.take(changed)
      }
    })
    return awaitWithTimeout(Effect.scoped(wait), `timed out waiting for ${count} pending requests (${event})`, timeout)
  }
}
