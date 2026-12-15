import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { win32 } from "node:path"
import { createInterface } from "node:readline"
import { connectNative, openDriver } from "../../src/computer-use/native-driver"
import type { Driver } from "../../src/computer-use/driver"

const signal = new AbortController().signal
const encode = (s: string) => Buffer.from(s).toString("base64")
const title = "普通窗口 | ' $(bad) ; 中文"
const bounds = `-99,100,600,800,11,22,${encode(title)}`
const row = `123,${bounds},333,${encode("Class")}`
const apps = "apps|11,333," + encode("Editor")
const list = "list|" + row + "|" + row.replace("123,", "124,")
const observe = "observe 123,11,22,333," + encode("Class")
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="
const frame = `frame|${row}|1|1|${png}`

type Exchange = [string, string]
const setup: Exchange[] = [
  ["ready", "ready"],
  ["apps", apps],
  ["list 11", list],
]

function helper(...replies: Exchange[]) {
  return spawn(
    process.execPath,
    [
      "-e",
      `
    const input = require("node:readline").createInterface({ input: process.stdin })
    const replies = ${JSON.stringify(replies)}
    input.on("line", line => {
      const [expected, reply] = replies.shift() || []
      if (line !== expected || reply === "exit") process.exit(1)
      if (reply === "stall") return
      if (reply === "large") { process.stdout.write("x".repeat(6 * 1024 * 1024)); return }
      process.stdout.write(reply.slice(0, 2))
      setTimeout(() => process.stdout.write(reply.slice(2) + "\\r\\n"), 5)
    })
  `,
    ],
    { stdio: "pipe" },
  )
}

async function choose(driver: Driver) {
  expect(await driver.apps(signal)).toEqual([{ id: "11", label: "Editor (11)" }])
  const windows = await driver.windows("11", signal)
  expect(windows).toEqual([
    { id: "123", label: title, bounds },
    { id: "124", label: title, bounds },
  ])
}

describe("native window capture", () => {
  test("groups by process, keeps titles out of commands, permits movement but binds one window", async () => {
    const driver = await connectNative(
      () => helper(...setup, [observe, frame.replace("-99,", "231,")]),
      () => {},
      signal,
    )
    try {
      await choose(driver)
      await expect(driver.observe("123\nlist", signal)).rejects.toThrow("窗口")
      expect(await driver.observe("123", signal)).toEqual({
        bounds: bounds.replace("-99,", "231,"),
        width: 1,
        height: 1,
        mime: "image/png",
        data: png,
      })
      await expect(driver.observe("124", signal)).rejects.toThrow("窗口")
      await expect(driver.apps(signal)).rejects.toThrow("窗口")
    } finally {
      await driver.close()
    }
  })

  test("a reused PID does not inherit its predecessor's list of windows", async () => {
    const driver = await connectNative(
      () => helper(["ready", "ready"], ["apps", apps], ["list 11", list.replaceAll(",333,", ",444,")]),
      () => {},
      signal,
    )
    try {
      await driver.apps(signal)
      expect(await driver.windows("11", signal)).toEqual([])
      await expect(driver.observe("123", signal)).rejects.toThrow("窗口")
    } finally {
      await driver.close()
    }
  })

  test("rejects a changed identity, blank or locked desktop and invalid image reports", async () => {
    const failures = [
      frame.replace(",333,", ",444,"),
      frame.replace(",22,", ",77,"),
      frame.replace(encode("Class"), encode("Other")),
      frame.replace("|1|1|", "|2|1|"),
      frame.slice(0, -16),
      "empty",
      "locked",
      "gone",
    ]
    const driver = await connectNative(
      () => helper(...setup, ...failures.map((reply): Exchange => [observe, reply])),
      () => {},
      signal,
    )
    try {
      await choose(driver)
      for (const _ of failures) await expect(driver.observe("123", signal)).rejects.toThrow()
    } finally {
      await driver.close()
    }
  })

  test("cancelling a stuck capture kills it and never replays it on the replacement helper", async () => {
    const first = helper(...setup, [observe, "stall"])
    let starts = 0
    let losses = 0
    const driver = await connectNative(
      () => (++starts === 1 ? first : helper([observe, frame])),
      () => {
        losses++
      },
      signal,
    )
    try {
      await choose(driver)
      const abort = new AbortController()
      const capture = driver.observe("123", abort.signal)
      await expect(driver.observe("123", signal)).rejects.toThrow("正在进行")
      abort.abort()
      await expect(capture).rejects.toThrow("取消")
      expect(starts).toBe(1)
      expect(first.killed).toBe(true)
      expect((await driver.observe("123", signal)).data).toBe(png)
      expect(starts).toBe(2)
      expect(losses).toBe(0)
    } finally {
      await driver.close()
    }
  })

  for (const mode of ["exit", "large", "stall"]) {
    test(`stops on helper failure without exposing its output (${mode})`, async () => {
      let losses = 0
      const driver = await connectNative(
        () => helper(["ready", "ready"], ["apps", mode]),
        () => {
          losses++
        },
        signal,
        1500,
      )
      try {
        await expect(driver.apps(signal)).rejects.toThrow()
        await expect(driver.apps(signal)).rejects.toThrow("关闭")
        expect(losses).toBe(1)
      } finally {
        await driver.close()
      }
    })
  }

  test.if(process.platform === "win32" && process.arch === "x64")(
    "native smoke test captures only a synthetic Windows Forms window",
    async () => {
      const cwd = win32.join(process.env.SystemRoot!, "System32")
      const exe = win32.join(cwd, "WindowsPowerShell", "v1.0", "powershell.exe")
      const fixture = spawn(
        exe,
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `
        $ErrorActionPreference='Stop'
        Add-Type -AssemblyName System.Windows.Forms
        $form = New-Object System.Windows.Forms.Form
        $form.Text = 'RedSpace capture smoke test'
        $form.BackColor = [System.Drawing.Color]::Blue
        $panel = New-Object System.Windows.Forms.Panel
        $panel.BackColor = [System.Drawing.Color]::Yellow
        $panel.Dock = 'Left'
        $form.Controls.Add($panel)
        $form.Add_Shown({ [Console]::WriteLine('ready') })
        [System.Windows.Forms.Application]::Run($form)
      `,
        ],
        { cwd, windowsHide: true, stdio: "pipe" },
      )
      const lines = createInterface({ input: fixture.stdout })
      const timer = setTimeout(() => fixture.kill(), 22_000)
      try {
        expect((await lines[Symbol.asyncIterator]().next()).value).toBe("ready")
        const driver = await openDriver(() => {}, signal)
        try {
          const [app] = (await driver.apps(signal)).filter((app) => app.id === String(fixture.pid))
          const [target] = await driver.windows(app.id, signal)
          expect(target.label).toBe("RedSpace capture smoke test")
          const image = await driver.observe(target.id, signal)
          expect(image.bounds).toBe(target.bounds)
          expect(image.width).toBeGreaterThan(100)
          expect(image.mime).toBe("image/png")
        } finally {
          await driver.close()
        }
      } finally {
        clearTimeout(timer)
        lines.close()
        fixture.kill()
      }
    },
  )
})
