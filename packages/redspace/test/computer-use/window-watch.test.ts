import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { monitorWindow, watchWindow } from "../../src/computer-use/window-watch"

// Exercise the actual pipe protocol, polling, failure and teardown with a local process.
function observer(...replies: string[]) {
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
          if (line !== "") process.exit(3)
          const reply = replies.shift() ?? "ok"
          if (reply === "exit") process.exit(1)
          if (reply !== "stall") process.stdout.write(reply + "\\n")
        })`,
    ],
    { stdio: "pipe" },
  )
}

describe("single-window intervention watcher", () => {
  test.if(process.platform === "win32")(
    "Windows PowerShell loads the native probe and rejects a nonexistent HWND",
    async () => {
      const controller = new AbortController()
      try {
        await expect(watchWindow("4294967295", () => {}, controller.signal)).rejects.toThrow("目标窗口")
      } finally {
        controller.abort()
      }
    },
    15000,
  )

  test("rejects invalid handles before starting a host process", async () => {
    for (const value of ["", "0", "011", "-1", "123\n\n", "0x55", "4294967296", "123;exit"]) {
      await expect(watchWindow(value, () => {}, new AbortController().signal)).rejects.toThrow("无效的窗口 ID")
    }
  })

  test("failed initialization never grants a lease or fires an active lease callback", async () => {
    const paused: string[] = []
    await expect(
      monitorWindow(observer("gone"), "123", (s) => paused.push(s), new AbortController().signal),
    ).rejects.toThrow("目标窗口")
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
      await expect(watch.check()).rejects.toThrow("用户正在操作")
      await expect(watch.check()).rejects.toThrow("用户正在操作")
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
      await expect(watch.check()).rejects.toThrow("目标窗口")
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
        await expect(watch.check()).rejects.toThrow("监视失效")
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
    await expect(check).rejects.toThrow("已关闭")
    await expect(watch.check()).rejects.toThrow("已关闭")
    expect(child.killed).toBe(true)
    expect(paused).toEqual([])
  })

  test("cancellation during startup prevents registration", async () => {
    const controller = new AbortController()
    const child = observer("stall")
    const watch = monitorWindow(child, "123", () => {}, controller.signal)
    controller.abort()
    await expect(watch).rejects.toThrow("已关闭")
    expect(child.killed).toBe(true)
  })
})
