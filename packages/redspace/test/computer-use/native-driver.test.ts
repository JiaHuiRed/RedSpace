// Async assert lets Windows service the child pipe before matching a rejection.
import { rejects } from "node:assert/strict"
import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { win32 } from "node:path"
import { createInterface } from "node:readline"
import { crc32, deflateSync } from "node:zlib"
import { connectNative, openDriver, UnsupportedCapture } from "../../src/computer-use/native-driver"
import type { Driver, Frame } from "../../src/computer-use/driver"

const signal = new AbortController().signal
const encode = (s: string) => Buffer.from(s).toString("base64")
const title = "普通窗口 | ' $(bad) ; 中文"
const bounds = `-99,100,600,800,11,22,${encode(title)}`
const row = `123,${bounds},333,${encode("Class")}`
const apps = "apps|11,333," + encode("Editor")
const list = "list|" + row + "|" + row.replace("123,", "124,")
const observe = "observe 123,11,22,333," + encode("Class")

// Small valid grayscale PNGs at the exact physical or scaled sizes expected on the pipe.
function screenshot(width: number, height: number) {
  function word(n: number) {
    const bytes = Buffer.alloc(4)
    bytes.writeUInt32BE(n)
    return bytes
  }
  function chunk(name: string, payload: Buffer) {
    const data = Buffer.concat([Buffer.from(name), payload])
    return Buffer.concat([word(payload.length), data, word(crc32(data))])
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.concat([word(width), word(height), Buffer.from([1, 0, 0, 0, 0])])),
    chunk("IDAT", deflateSync(Buffer.alloc((1 + Math.ceil(width / 8)) * height))),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64")
}

const png = screenshot(600, 800)
const fingerprint = Buffer.alloc(32 * 32 * 3, 128).toString("base64")
const frame = `frame|${row}|0,0,600,800|600|800|${fingerprint}|${png}`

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

const fixture = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies 'System.dll','System.Drawing.dll','System.Windows.Forms.dll' -TypeDefinition @'
using System;
using System.Drawing;
using System.Threading;
using System.Windows.Forms;
using System.Runtime.InteropServices;

public static class RedSpaceCaptureFixture {
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  public static void Run() {
    if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero) throw new InvalidOperationException();
    var form = new Form { Text = "RedSpace capture smoke test", AutoScaleMode = AutoScaleMode.None,
      ClientSize = new Size(640, 320), BackColor = Color.Blue };
    var panel = new Panel { BackColor = Color.Yellow, Dock = DockStyle.Left, Width = 320 };
    form.Controls.Add(panel);
    form.Shown += delegate {
      // The fixture is an ordinary visible window, even if a launcher supplied SW_HIDE.
      ShowWindow(form.Handle, 1);
      if (!IsWindowVisible(form.Handle)) throw new InvalidOperationException("Fixture is not visible.");
      form.Refresh();
      Console.WriteLine((uint)form.Handle.ToInt64());
      var reader = new Thread((ThreadStart)delegate {
        if (Console.ReadLine() == "blank") form.BeginInvoke((Action)delegate {
          panel.Hide();
          form.BackColor = Color.Black;
          form.Refresh();
          Console.WriteLine("blank");
        });
      });
      reader.IsBackground = true;
      reader.Start();
    };
    Application.Run(form);
  }
}
'@
[RedSpaceCaptureFixture]::Run()
`

function expectMiddleRGB(image: Frame, x: number, rgb: [number, number, number]) {
  const bytes = Buffer.from(image.fingerprint!, "base64")
  expect(bytes).toHaveLength(32 * 32 * 3)
  const i = (16 * 32 + x) * 3
  rgb.forEach((value, channel) => expect(Math.abs(bytes[i + channel] - value)).toBeLessThanOrEqual(2))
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
      await rejects(driver.observe("123\nlist", signal), /窗口/)
      expect(await driver.observe("123", signal)).toEqual({
        bounds: bounds.replace("-99,", "231,"),
        width: 600,
        height: 800,
        fingerprint,
        mime: "image/png",
        data: png,
      })
      await rejects(driver.observe("124", signal), /窗口/)
      await rejects(driver.apps(signal), /窗口/)
    } finally {
      await driver.close()
    }
  })

  test("rejects invalid regions before writing, including attempts to inject pipe commands", async () => {
    const request = observe + " 999,999,1,1"
    const tiny = `frame|${row}|599,799,1,1|1|1|${fingerprint}|${screenshot(1, 1)}`
    const driver = await connectNative(
      () => helper(...setup, [request, tiny]),
      () => {},
      signal,
    )
    try {
      await choose(driver)
      const region = { x: 999, y: 999, width: 1, height: 1 }
      for (const bad of [
        { x: -1 },
        { x: 1000 },
        { x: 1.3 },
        { y: Infinity },
        { y: NaN },
        { width: 0 },
        { height: 0 },
        { width: 2 },
        { height: 2 },
        { height: "1\napps" as unknown as number },
      ]) {
        await rejects(driver.observe("123", signal, { ...region, ...bad }), /截图区域/)
      }
      expect(await driver.observe("123", signal, region)).toMatchObject({ bounds, width: 1, height: 1, fingerprint })
    } finally {
      await driver.close()
    }
  })

  test("requires the exact crop and uses physical pixels before scaling a 4K window", async () => {
    const hd = row.replace(",600,800,", ",3840,2160,")
    const region = { x: 351, y: 250, width: 100, height: 250 }
    const request = observe + " 351,250,100,250"
    const crop = `frame|${hd}|1347,540,385,540|385|540|${fingerprint}|${screenshot(385, 540)}`
    const driver = await connectNative(
      () =>
        helper(
          ...setup,
          [request, crop.replace("1347,540,385,540", "0,0,3840,2160")],
          [request, crop.replace("1347,540", "1348,540")],
          [request, crop.replace("|385|540|", "|384|540|").replace(screenshot(385, 540), screenshot(384, 540))],
          [request, crop],
          [
            observe + " 250,250,500,500",
            `frame|${hd}|960,540,1920,1080|1460|821|${fingerprint}|${screenshot(1460, 821)}`,
          ],
        ),
      () => {},
      signal,
    )
    try {
      await choose(driver)
      for (let i = 0; i < 3; i++) await rejects(driver.observe("123", signal, region), /无效数据/)
      const resized = bounds.replace(",600,800,", ",3840,2160,")
      const result = driver.observe("123", signal, region)
      region.x = 352
      expect(await result).toMatchObject({ bounds: resized, width: 385, height: 540, fingerprint })
      const large = await driver.observe("123", signal, { x: 250, y: 250, width: 500, height: 500 })
      expect(large).toMatchObject({ bounds: resized, width: 1460, height: 821 })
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
      await rejects(driver.observe("123", signal), /窗口/)
    } finally {
      await driver.close()
    }
  })

  test("surfaces only a fixed message for unsupported, blocked or blank captures", async () => {
    const driver = await connectNative(
      () => helper(...setup, [observe, "empty"], [observe, "blocked"], [observe, "unsupported"]),
      () => {},
      signal,
    )
    try {
      await choose(driver)
      for (let i = 0; i < 3; i++) await rejects(driver.observe("123", signal), UnsupportedCapture)
    } finally {
      await driver.close()
    }
  })

  test("rejects missing, malformed and wrong-size RGB fingerprints", async () => {
    const failures = ["", fingerprint.slice(4), fingerprint + "AAAA", "!" + fingerprint.slice(1)]
    const driver = await connectNative(
      () => helper(...setup, ...failures.map((value): Exchange => [observe, frame.replace(fingerprint, value)])),
      () => {},
      signal,
    )
    try {
      await choose(driver)
      for (const _ of failures) await rejects(driver.observe("123", signal), /无效数据/)
    } finally {
      await driver.close()
    }
  })

  test("rejects a changed identity, locked desktop and invalid image reports", async () => {
    const failures = [
      frame.replace(",333,", ",444,"),
      frame.replace(",22,", ",77,"),
      frame.replace(encode("Class"), encode("Other")),
      frame.replace(png, screenshot(1, 1)),
      frame.slice(0, -16),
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
      for (const _ of failures) await rejects(driver.observe("123", signal))
    } finally {
      await driver.close()
    }
  })

  test("cancelling a stuck capture kills it and never replays it on the replacement helper", async () => {
    const first = helper(...setup, [observe + " 0,0,500,500", "stall"])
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
      const capture = driver.observe("123", abort.signal, { x: 0, y: 0, width: 500, height: 500 })
      await rejects(driver.observe("123", signal), /正在进行/)
      abort.abort()
      await rejects(capture, /取消/)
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
        await rejects(driver.apps(signal))
        await rejects(driver.apps(signal), /关闭/)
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
      const child = spawn(exe, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Sta", "-Command", fixture], {
        cwd,
        windowsHide: false,
        stdio: "pipe",
      })
      const lines = createInterface({ input: child.stdout })
      const events = lines[Symbol.asyncIterator]()
      const timer = setTimeout(() => child.kill(), 22_000)
      try {
        const id = String((await events.next()).value)
        expect(id).toMatch(/^\d+$/)
        const driver = await openDriver(() => {}, signal)
        try {
          const pid = String(child.pid)
          expect((await driver.apps(signal)).some((app) => app.id === pid)).toBe(true)
          const target = (await driver.windows(pid, signal)).find((item) => item.id === id)
          expect(target?.label).toBe("RedSpace capture smoke test")
          const image = await driver.observe(id, signal)
          expect(image.bounds).toBe(target!.bounds)
          expect(image.width).toBeGreaterThan(100)
          expect(image.mime).toBe("image/png")
          expectMiddleRGB(image, 8, [255, 255, 0])
          expectMiddleRGB(image, 24, [0, 0, 255])
          const [, , width, height] = image.bounds.split(",").map(Number)
          for (const x of [200, 700]) {
            const part = await driver.observe(id, signal, { x, y: 500, width: 100, height: 100 })
            expect(part.bounds).toBe(image.bounds)
            expect(part.width).toBe(Math.ceil(((x + 100) * width) / 1000) - Math.floor((x * width) / 1000))
            expect(part.height).toBe(Math.ceil((600 * height) / 1000) - Math.floor(height / 2))
            expectMiddleRGB(part, 16, x === 200 ? [255, 255, 0] : [0, 0, 255])
          }
          // Window decorations must not turn an all-black client into a valid observation.
          child.stdin.write("blank\n")
          expect((await events.next()).value).toBe("blank")
          await rejects(driver.observe(id, signal), UnsupportedCapture)
        } finally {
          await driver.close()
        }
      } finally {
        clearTimeout(timer)
        lines.close()
        child.kill()
      }
    },
    30_000,
  )
})
