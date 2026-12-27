import { describe, expect, test } from "bun:test"
import type { WindowDisplayState } from "../preload/types"
import {
  mobileGatewayForWindow,
  safeSidecarReason,
  sidecarFailure,
  trackHostSignal,
  trackWindowDisplayState,
} from "./host-bridge"

describe("mobile gateway for the active server", () => {
  const method = () => (): never => {
    throw new Error("checking the bridge must not invoke IPC")
  }
  const gateway = {
    getMobileGatewayStatus: method(),
    startMobileGateway: method(),
    refreshMobileGatewayPairingCode: method(),
    stopMobileGateway: method(),
    revokeMobileGatewayDevice: method(),
    delegateMobileGatewayApproval: method(),
    stopMobileGatewayApproval: method(),
  }

  test("passes only the gateway methods through for both local keys", () => {
    const api = { ...gateway, openPath: method() }
    for (const key of ["desktop:local", "sidecar"]) {
      expect(mobileGatewayForWindow(key, api)).toEqual(gateway)
    }
  })

  test("does not expose the local gateway to other connections", () => {
    for (const key of ["http://localhost:4096", "wsl:Ubuntu", "ssh:host", ""]) {
      expect(mobileGatewayForWindow(key, gateway)).toBeUndefined()
    }
  })

  test("rejects incomplete preload APIs and non-callable methods, including approval controls", () => {
    expect(mobileGatewayForWindow("desktop:local", {})).toBeUndefined()
    for (const name of Object.keys(gateway)) {
      expect(mobileGatewayForWindow("sidecar", { ...gateway, [name]: undefined })).toBeUndefined()
      expect(mobileGatewayForWindow("sidecar", { ...gateway, [name]: true })).toBeUndefined()
    }
  })
})

const state = (visible: boolean, minimized: boolean, maximized: boolean): WindowDisplayState => ({
  visible,
  minimized,
  maximized,
})

describe("renderer host bridge", () => {
  test("maps only the failed sidecar phase to a failure", () => {
    const retry = async () => {}
    expect(sidecarFailure({ phase: "running", attempt: 0 }, retry)).toBeUndefined()
    expect(
      sidecarFailure({ phase: "recovering", attempt: 2, delayMs: 3000, reason: "exited with code 1" }, retry),
    ).toBeUndefined()

    const failure = sidecarFailure({ phase: "failed", attempt: 3, reason: "gave up after 3 restart attempts" }, retry)
    expect(failure).toEqual({ reason: "gave up after 3 restart attempts", retry })
  })

  test("shows the last failed stage and discards unexpected diagnostics from IPC", () => {
    const retry = async () => {}
    const phase = "failed" as const
    const state = { phase, attempt: 3, reason: "gave up after 3 restart attempts" }
    const failure = { stage: "health", completed: "listen", reason: "timeout" } as const
    const message = sidecarFailure({ ...state, failure }, retry, "zh")?.reason
    expect(message).toContain("检查服务健康状态")
    expect(message).toContain("监听端口")
    expect(message).toContain("已尝试重启 3 次")
    expect(sidecarFailure({ ...state, failure }, retry, "en")?.reason).toContain("Timed out while checking service health")
    expect(sidecarFailure({ ...state, reason: "private 123" }, retry, "zh")?.reason).toBe("已停止自动重启。")
    for (const key of ["stage", "completed", "reason"]) {
      const invalid = { ...failure, [key]: "secret full URL" }
      expect(sidecarFailure({ ...state, failure: invalid }, retry)?.reason).toBe(state.reason)
    }
  })

  test("passes through only supervisor failure templates", () => {
    expect(safeSidecarReason("gave up after 3 restart attempts")).toBe("gave up after 3 restart attempts")
    expect(safeSidecarReason("restarted 5 times within 600000ms")).toBe("restarted 5 times within 600000ms")
    expect(safeSidecarReason(undefined)).toBe("sidecar recovery stopped")
    expect(safeSidecarReason("")).toBe("sidecar recovery stopped")
  })

  test("does not relay unknown errors, paths or credentials", () => {
    for (const reason of [
      "spawn C:\\Users\\me\\.redcode\\secret failed",
      "connect ECONNREFUSED 127.0.0.1:4096 password=hunter2",
      "exited with code 1",
      "gave up after 3 restart attempts\nC:\\Users\\me\\secret",
    ]) {
      expect(safeSidecarReason(reason)).toBe("sidecar recovery stopped")
    }
  })

  test("applies the first read when no native event arrived", async () => {
    const initial = deferred<WindowDisplayState>()
    const applied: WindowDisplayState[] = []
    const source = fakeSource(initial.promise)

    const stop = trackWindowDisplayState(source, (next) => applied.push(next))
    initial.resolve(state(true, false, false))
    await flush()

    expect(applied).toEqual([state(true, false, false)])
    stop()
  })

  test("drops a stale first read once a newer native event has arrived", async () => {
    const initial = deferred<WindowDisplayState>()
    const applied: WindowDisplayState[] = []
    const source = fakeSource(initial.promise)

    const stop = trackWindowDisplayState(source, (next) => applied.push(next))
    source.emit(state(false, false, false))
    initial.resolve(state(true, false, false))
    await flush()

    expect(applied).toEqual([state(false, false, false)])
    stop()
  })

  test("drops the first read when the subscription delivers a synchronous snapshot", async () => {
    const initial = deferred<WindowDisplayState>()
    const applied: WindowDisplayState[] = []
    const source = {
      getWindowDisplayState: () => initial.promise,
      onWindowDisplayState(cb: (state: WindowDisplayState) => void) {
        cb(state(false, true, false))
        return () => {}
      },
    }

    const stop = trackWindowDisplayState(source, (next) => applied.push(next))
    initial.resolve(state(true, false, false))
    await flush()

    expect(applied).toEqual([state(false, true, false)])
    stop()
  })

  test("applies nothing after cleanup", async () => {
    const initial = deferred<WindowDisplayState>()
    const applied: WindowDisplayState[] = []
    const source = fakeSource(initial.promise)

    const stop = trackWindowDisplayState(source, (next) => applied.push(next))
    stop()
    // 模拟已排队到渲染层的原生事件与尚未返回的首读。
    source.emitAll(state(false, false, false))
    initial.resolve(state(true, false, false))
    await flush()

    expect(applied).toEqual([])
  })

  test("first read failures leave the event subscription in place", async () => {
    const initial = deferred<WindowDisplayState>()
    const applied: WindowDisplayState[] = []
    const source = fakeSource(initial.promise)

    const stop = trackWindowDisplayState(source, (next) => applied.push(next))
    initial.reject(new Error("no window"))
    await flush()
    source.emit(state(true, false, true))
    expect(applied).toEqual([state(true, false, true)])
    stop()
  })

  test("tolerates the minimal headless window.api bridge", () => {
    const stop = trackWindowDisplayState({}, () => {
      throw new Error("must not apply")
    })
    expect(typeof stop).toBe("function")
    stop()
  })

  test("generic tracker keeps subscribing when the preload has no first read", async () => {
    const applied: string[] = []
    let listener: ((state: string) => void) | undefined
    const stop = trackHostSignal(
      {
        on(cb: (state: string) => void) {
          listener = cb
          return () => {
            listener = undefined
          }
        },
      },
      (state) => applied.push(state),
    )

    listener?.("failed")
    await flush()
    expect(applied).toEqual(["failed"])

    stop()
    expect(listener).toBeUndefined()
  })

  test("generic tracker drops a stale first read when an event arrived first", async () => {
    const initial = deferred<string>()
    const applied: string[] = []
    let listener: ((state: string) => void) | undefined
    const stop = trackHostSignal(
      {
        get: () => initial.promise,
        on(cb: (state: string) => void) {
          listener = cb
          return () => {}
        },
      },
      (state) => applied.push(state),
    )

    listener?.("recovering")
    initial.resolve("failed")
    await flush()
    expect(applied).toEqual(["recovering"])
    stop()
  })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function fakeSource(initial: Promise<WindowDisplayState>) {
  const listeners = new Set<(state: WindowDisplayState) => void>()
  const captured: Array<(state: WindowDisplayState) => void> = []
  return {
    getWindowDisplayState: () => initial,
    onWindowDisplayState(cb: (state: WindowDisplayState) => void) {
      listeners.add(cb)
      captured.push(cb)
      return () => {
        listeners.delete(cb)
      }
    },
    emit(next: WindowDisplayState) {
      for (const listener of listeners) listener(next)
    },
    // 模拟主进程已经排队、清理后才送达的 IPC 回调。
    emitAll(next: WindowDisplayState) {
      for (const callback of captured) callback(next)
    },
  }
}

async function flush() {
  await Promise.resolve()
  await Promise.resolve()
}
