import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { monitorWindow, watchWindow } from "../../src/computer-use/window-watch"

// Exercise the actual pipe protocol, polling, failure and teardown with a local process.
function observer(...replies: (string | [command: string, reply: string])[]) {
  return spawn(
    process.execPath,
    [
      "-e",
      `const input = require("node:readline").createInterface({ input: process.stdin })
        const replies = ${JSON.stringify(replies)}
        let target = false
        input.on("line", line => {
          if (!target) {
            if (line !== "123") process.exit(2)
            target = true
            return
          }
          const entry = replies[0]
          if (Array.isArray(entry) && line === "") {
            process.stdout.write("ok\\n")
            return
          }
          replies.shift()
          const [expected, reply] = Array.isArray(entry) ? entry : ["", entry ?? "ok"]
          if (line !== expected) process.exit(3)
          if (reply === "exit") process.exit(1)
          if (reply !== "stall") process.stdout.write(reply + "\\n")
        })`,
    ],
    { stdio: "pipe" },
  )
}

async function rejection(promise: Promise<unknown>) {
  try {
    await promise
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error("预期调用失败，但它成功了")
}

describe("single-window intervention watcher", () => {
  const action = { kind: "click" as const, x: 2, y: 4, width: 100, height: 100 }
  const bounds = "0,0,100,100,17,19,VGVzdA=="
  const send = "send click " + bounds + " none 2 4 100 100"

  test("dispatch is bound to the exact action and only a sent response confirms it", async () => {
    const child = observer("ok", [send, "sent"], [send, "rejected"])
    const watch = await monitorWindow(child, "123", () => {}, new AbortController().signal)
    try {
      expect(await watch.dispatch(action, bounds, undefined)).toBe(true)
      expect(await watch.dispatch(action, bounds, undefined)).toBe(false)
    } finally {
      watch()
    }
  })

  test("an observation response cannot confirm a dispatched action", async () => {
    const paused: string[] = []
    const watch = await monitorWindow(
      observer("ok", [send, "ok"]),
      "123",
      (s) => paused.push(s),
      new AbortController().signal,
    )
    try {
      expect(await rejection(watch.dispatch(action, bounds, undefined))).toContain("监视失效")
      expect(paused).toHaveLength(1)
    } finally {
      watch()
    }
  })

  test("revocation cancels queued dispatch before any command can follow an in-flight inspection", async () => {
    const controller = new AbortController()
    const child = observer("ok", ["focus", "stall"])
    const watch = await monitorWindow(child, "123", () => {}, controller.signal)
    const pending = Promise.allSettled([watch.inspect(), watch.dispatch(action, bounds, undefined)])
    controller.abort()
    for (const result of await pending) {
      expect(result.status).toBe("rejected")
      if (result.status === "rejected") expect(result.reason.message).toContain("已关闭")
    }
    expect(child.killed).toBe(true)
  })

  test("point evidence preserves screenshot pixels, signed RuntimeIds and only a scoped UIA name", async () => {
    const name = "目录 | 下一个\n标签"
    const response = "control|42/123/-7|TabItem|" + Buffer.from(name).toString("base64") + "|0|1|0|42/-25"
    const child = observer("ok", ["point 37 0 38 19", response])
    const watch = await monitorWindow(child, "123", () => {}, new AbortController().signal)
    try {
      expect(await watch.inspect({ x: 37, y: 0, width: 38, height: 19 })).toEqual({
        id: "42/123/-7",
        role: "TabItem",
        name,
        password: false,
        enabled: true,
        focused: false,
        scrollID: "42/-25",
      })
    } finally {
      watch()
    }
  })

  test("focus requests never borrow an earlier answer and password fields carry no label", async () => {
    const child = observer(
      "ok",
      ["focus", "control|42/89|Edit||1|1|1|"],
      ["focus", "none"],
      ["focus", "control|42/90|Edit||0|0|1|"],
    )
    const watch = await monitorWindow(child, "123", () => {}, new AbortController().signal)
    try {
      const [password, missing, disabled] = await Promise.all([watch.inspect(), watch.inspect(), watch.inspect()])
      expect(password).toEqual({ id: "42/89", role: "Edit", name: "", password: true, enabled: true, focused: true })
      expect(missing).toBeUndefined()
      expect(disabled).toEqual({ id: "42/90", role: "Edit", name: "", password: false, enabled: false, focused: true })
      await watch.check()
    } finally {
      watch()
    }
  })

  test("invalid screenshot geometry is rejected before sending data to the host", async () => {
    const watch = await monitorWindow(observer("ok", ["focus", "none"]), "123", () => {}, new AbortController().signal)
    try {
      for (const value of [-1, 2.5, NaN, Infinity, 8, 0xffffffff]) {
        expect(await rejection(watch.inspect({ x: value, y: 2, width: 8, height: 8 }))).toContain("坐标无效")
      }
      expect(await rejection(watch.inspect({ x: 0, y: 0, width: 1, height: 0 }))).toContain("坐标无效")
      expect(await watch.inspect()).toBeUndefined()
    } finally {
      watch()
    }
  })

  for (const invalid of [
    "ok",
    "control|42/2|Edit||0|1|0|",
    "control|42/2|Edit|YWJj|1|1|1|",
    "control|42/2147483648|Edit||0|1|1|",
    "control|42/2|Edit||0|1|1|invalid",
  ]) {
    test("unverifiable focus fails closed: " + invalid, async () => {
      const paused: string[] = []
      const watch = await monitorWindow(
        observer("ok", ["focus", invalid]),
        "123",
        (s) => paused.push(s),
        new AbortController().signal,
      )
      try {
        expect(await rejection(watch.inspect())).toContain("监视失效")
        expect(paused).toHaveLength(1)
      } finally {
        watch()
      }
    })
  }

  test("user takeover during UIA inspection supersedes metadata and cancels later probes", async () => {
    const watch = await monitorWindow(
      observer("ok", ["point 1 2 3 4", "busy"]),
      "123",
      () => {},
      new AbortController().signal,
    )
    try {
      expect(await rejection(watch.inspect({ x: 1, y: 2, width: 3, height: 4 }))).toContain("用户正在操作")
      expect(await rejection(watch.check())).toContain("用户正在操作")
    } finally {
      watch()
    }
  })

  test.if(process.platform === "win32")(
    "Windows PowerShell loads the native probe and rejects a nonexistent HWND",
    async () => {
      const controller = new AbortController()
      try {
        expect(await rejection(watchWindow("4294967295", () => {}, controller.signal))).toContain("目标窗口")
      } finally {
        controller.abort()
      }
    },
    15000,
  )

  test("rejects invalid handles before starting a host process", async () => {
    for (const value of ["", "0", "011", "-1", "123\n\n", "0x55", "4294967296", "123;exit"]) {
      expect(await rejection(watchWindow(value, () => {}, new AbortController().signal))).toContain("无效的窗口 ID")
    }
  })

  test("failed initialization never grants a lease or fires an active lease callback", async () => {
    const paused: string[] = []
    expect(
      await rejection(monitorWindow(observer("gone"), "123", (s) => paused.push(s), new AbortController().signal)),
    ).toContain("目标窗口")
    expect(paused).toEqual([])
  })

  test("fresh sample before dispatch detects intervention even before the next poll", async () => {
    const paused: string[] = []
    const watch = await monitorWindow(
      observer("ok", "ok", "busy"),
      "123",
      (s) => paused.push(s),
      new AbortController().signal,
    )
    try {
      await watch.check()
      expect(await rejection(watch.check())).toContain("用户正在操作")
      expect(await rejection(watch.check())).toContain("用户正在操作")
      expect(paused).toHaveLength(1)
    } finally {
      watch()
    }
  })

  test("background polling pauses on a lost window without waiting for a click", async () => {
    const reason = Promise.withResolvers<string>()
    const watch = await monitorWindow(observer("ok", "gone"), "123", reason.resolve, new AbortController().signal)
    try {
      expect(await reason.promise).toContain("目标窗口")
      expect(await rejection(watch.check())).toContain("目标窗口")
    } finally {
      watch()
    }
  })

  for (const reply of ["exit", "failed", "unexpected", "stall"]) {
    test("monitor failure blocks dispatch and pauses once: " + reply, async () => {
      const paused: string[] = []
      const watch = await monitorWindow(
        observer("ok", reply),
        "123",
        (s) => paused.push(s),
        new AbortController().signal,
        200,
      )
      try {
        expect(await rejection(watch.check())).toContain("监视失效")
        expect(paused).toHaveLength(1)
      } finally {
        watch()
      }
    })
  }

  test("an explicit probe queued behind another sample cannot reuse its answer", async () => {
    const watch = await monitorWindow(observer("ok", "ok", "gone"), "123", () => {}, new AbortController().signal)
    try {
      const results = await Promise.allSettled([watch.check(), watch.check()])
      expect(results.map((entry) => entry.status)).toEqual(["fulfilled", "rejected"])
    } finally {
      watch()
    }
  })

  test("abort cancels an in-flight check, cleans up and does not pause twice", async () => {
    const paused: string[] = []
    const controller = new AbortController()
    const child = observer("ok", "stall")
    const watch = await monitorWindow(child, "123", (s) => paused.push(s), controller.signal)
    const check = watch.check()
    controller.abort()
    watch()
    expect(await rejection(check)).toContain("已关闭")
    expect(await rejection(watch.check())).toContain("已关闭")
    expect(child.killed).toBe(true)
    expect(paused).toEqual([])
  })

  test("cancellation during startup prevents registration", async () => {
    const controller = new AbortController()
    const child = observer("stall")
    const watch = monitorWindow(child, "123", () => {}, controller.signal)
    controller.abort()
    expect(await rejection(watch)).toContain("已关闭")
    expect(child.killed).toBe(true)
  })
})
