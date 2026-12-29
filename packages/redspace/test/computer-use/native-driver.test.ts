import { fixtureWire } from "./fixture-wire"
// Async assert lets Windows service the child pipe before matching a rejection.
import { rejects } from "node:assert/strict"
import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { win32 } from "node:path"
import { createInterface } from "node:readline"
import { crc32, deflateSync } from "node:zlib"
import { connectNative, openDriver, UnsupportedCapture } from "../../src/computer-use/native-driver"
import { parseTree, treeBytes } from "../../src/computer-use/native-tree"
import { parsePolicy } from "../../src/computer-use/policy"
import type { Driver, Frame } from "../../src/computer-use/driver"
import { createController } from "../../src/computer-use/controller"
import { monitorWindow } from "../../src/computer-use/window-watch"

const signal = new AbortController().signal
const encode = (s: string) => Buffer.from(s).toString("base64")
const title = "普通窗口 | ' $(bad) ; 中文"
const bounds = `-99,100,600,800,11,22,${encode(title)},333,${encode("Class")},96`
const row = `123,${bounds}`
const apps = "apps|11,333," + encode("Editor")
const list = "list|" + row + "|" + row.replace("123,", "124,")
const observe = "observe 123,11,22,333," + encode("Class")
const controls = "controls 123,11,22,333," + encode("Class")
const name = "中文, |\n按钮 ' $(bad)"
const tree = [
  "tree",
  row,
  "7/-3,,Pane,,500,499,1",
  `7/1,7/-3,Button,${encode(name)},0,999,1`,
  `7/2,7/-3,Button,${encode(name)},500,499,0`,
  "7/-2147483648/2147483647,,Edit,,750,25,1",
].join("|")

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
const frame = `frame|${row}|0,0,600,800|600|800|${fingerprint}|${png}|wgc`

type Exchange = [string, string]
const setup: Exchange[] = [
  ["ready", "ready"],
  ["apps", apps],
  ["list 11", list],
]

function helper(...replies: Exchange[]) {
  return transcript("capture", ...replies)
}

function transcript(role: "capture" | "watch", ...replies: Exchange[]) {
  // Multiple mock frames can exceed the Windows command-line limit. Keep the same pipe transcript.
  const compressed = deflateSync(JSON.stringify(replies)).toString("base64")
  return spawn(
    process.execPath,
    [
      "-e",
      `
    const input = require("node:readline").createInterface({ input: process.stdin })
    const replies = JSON.parse(require("node:zlib").inflateSync(Buffer.from("${compressed}", "base64")).toString())
    ${fixtureWire(role)}
    input.on("line", raw => receive(raw, line => {
      if ("${role}" === "watch" && line === "check") return process.stdout.write(respond("ok") + "\\n")
      const [expected, reply] = replies.shift() || []
      if (line !== expected || reply === "exit") process.exit(1)
      if (reply === "stall") return
      if (reply === "large") { process.stdout.write("x".repeat(6 * 1024 * 1024)); return }
      if (reply === "oversized tree") { process.stdout.write("x".repeat(${treeBytes + 65})); return }
      const output = respond(reply)
      process.stdout.write(output.slice(0, 2))
      setTimeout(() => process.stdout.write(output.slice(2) + "\\r\\n"), 5)
    }))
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

test("native guide uses only the approved window and sends no input over the pipe", async () => {
  const identity = observe.slice("observe ".length)
  const driver = await connectNative(
    () =>
      helper(
        ...setup,
        ["select " + identity + " " + encode(title), "selected"],
        ["guide " + identity + " " + bounds + " 250,375", "guide-ready"],
        ["guide -", "guide-cleared"],
      ),
    () => {},
    signal,
  )
  try {
    await choose(driver)
    await driver.highlight!("123", signal)
    expect(await driver.guide!("124", { bounds, x: 250, y: 375 }, signal)).toBe(false)
    expect(await driver.guide!("123", { bounds, x: 1000, y: 375 }, signal)).toBe(false)
    expect(await driver.guide!("123", { bounds, x: 250, y: 375 }, signal)).toBe(true)
    expect(await driver.guide!("123", undefined, signal)).toBe(true)
  } finally {
    await driver.close()
  }
})

test("local Export search resolves duplicates, rechecks the chosen control and clears without a frame or model", async () => {
  const sessionID = "ses_guide"
  const identity = observe.slice("observe ".length)
  const controlPage = [
    "tree",
    row,
    "7/1,,Button," + encode("Export") + ",250,375,1",
    "7/2,,Button," + encode("Export") + ",800,900,1",
  ].join("|")
  const partial = controlPage.slice(0, controlPage.lastIndexOf("|")) + "|+"
  const controller = createController(
    {
      publish: () => {},
      ask: async () => {
        throw Error("unexpected approval")
      },
    },
    (lost, active) =>
      connectNative(
        () =>
          helper(
            ...setup,
            ["select " + identity + " " + encode(title), "selected"],
            [controls, partial],
            [controls + " 1", "tree|" + row + "|+"],
            [controls, partial],
            [controls + " 1", "tree|" + row + "|invalid"],
            [controls, controlPage],
            [controls, controlPage],
            ["guide " + identity + " " + bounds + " 800,900", "guide-ready"],
            ["guide -", "guide-cleared"],
          ),
        lost,
        active,
      ),
    async () => {
      throw Error("the input watcher must not start")
    },
  )
  try {
    await controller.command({ type: "apps", sessionID })
    await controller.command({ type: "windows", sessionID, appID: "11" })
    expect((await controller.command({ type: "start", sessionID, windowID: "123", mode: "plan" })).state.phase).toBe(
      "active",
    )
    expect(
      (await controller.command({ type: "guide-find", sessionID: "ses_other", name: "Export" })).error,
    ).toBeDefined()
    const find = () => controller.command({ type: "guide-find", sessionID, name: "Export" })
    // A timed-out empty continuation or invalid tree cannot establish uniqueness.
    for (const result of [await find(), await find()]) {
      expect(result.guide?.candidates).toHaveLength(1)
      expect(result.guide?.partial).toBe(true)
      expect(result.guide?.marked).toBeUndefined()
    }
    const result = await find()
    const choices = result.guide?.candidates ?? []
    expect(choices.map(({ label, x, y }) => [label, x, y])).toEqual([
      ["Export", 250, 375],
      ["Export", 800, 900],
    ])
    expect(JSON.stringify(choices)).not.toContain("7/2")
    expect(result.preview).toBeUndefined()
    expect((await controller.command({ type: "guide-show", sessionID, candidate: choices[1]!.id })).guide?.marked).toBe(
      true,
    )
    expect((await controller.command({ type: "guide-clear", sessionID })).error).toBeUndefined()
    expect((await controller.command({ type: "guide-show", sessionID, candidate: choices[1]!.id })).error).toBeDefined()
    await controller.command({ type: "pause", sessionID })
    expect((await controller.command({ type: "guide-find", sessionID, name: "Export" })).error).toBeDefined()
  } finally {
    controller.stop()
  }
})

test("a lost watch after dispatch revokes the grant, unlike an ordinary pause", async () => {
  const sessionID = "ses_lost"
  const proof = "control|7/1|Button|" + encode("Home") + "|0|1|0|"
  const controller = createController(
    { publish: () => {}, ask: async () => 0 },
    (lost, signal) =>
      connectNative(
        () =>
          helper(
            ...setup,
            [observe.replace("observe ", "select ") + " " + encode(title), "selected"],
            [observe, frame],
          ),
        lost,
        signal,
      ),
    (id, pause, signal) =>
      monitorWindow(
        transcript(
          "watch",
          ["watch 123", "ok"],
          ["point 0 0 600 800", proof],
          ["send click " + bounds + " " + proof + " 0 0 600 800", "exit"],
        ),
        id,
        pause,
        signal,
      ),
  )
  try {
    await controller.command({ type: "apps", sessionID })
    await controller.command({ type: "windows", sessionID, appID: "11" })
    await controller.command({ type: "start", sessionID, windowID: "123", mode: "auto" })
    const access = controller.access(sessionID, "first", "auto")!
    const observationID = (await access.run(signal)).record!.afterID!
    const attempt = access.run(signal, { kind: "click", observationID, x: 0, y: 0, purpose: "Home" })
    expect(await attempt.catch((error: unknown) => error)).toMatchObject({
      record: { dispatch: "unconfirmed", outcome: "uncertain" },
    })
    expect(controller.availability(sessionID)).toBe("off")
    expect((await controller.command({ type: "resume", sessionID })).state.phase).toBe("off")
    expect(controller.access(sessionID, "next", "auto")).toBeUndefined()
  } finally {
    controller.stop()
  }
})

test("desktop session through both JSONL children: scoped preview, numbered invoke, changed frame and revocation", async () => {
  const sessionID = "ses_notes"
  const select = observe.replace("observe ", "select ") + " " + encode(title)
  const preview = observe.replace("observe ", "preview ")
  const local = frame.replace("|600|800|", "|387|516|").replace(png, screenshot(387, 516))
  const changed = frame.replace(fingerprint, Buffer.alloc(3072, 210).toString("base64"))
  const proof = "control|7/1|Button|" + encode("Next") + "|0|1|0|"
  const point = "point 0 799 600 800"
  const prompts: string[] = []
  const states: unknown[] = []
  const c = createController(
    {
      publish: (state) => states.push(state),
      ask: async ({ message }) => {
        prompts.push(message)
        return 0
      },
    },
    (lost, lifetime) =>
      connectNative(
        () =>
          helper(
            ...setup,
            [select, "selected"],
            [preview, local],
            [controls, tree.replace(encode(name), encode("Next"))],
            [observe, frame],
            [observe, changed],
            [observe, changed],
          ),
        lost,
        lifetime,
      ),
    (id, pause, signal) =>
      monitorWindow(
        transcript(
          "watch",
          ["watch 123", "ok"],
          [point, proof],
          [point, proof],
          ["send click " + bounds + " " + proof + " 0 799 600 800 invoke", "sent"],
          [point, proof],
        ),
        id,
        pause,
        signal,
      ),
    Date.now,
    async () => {},
  )
  try {
    expect((await c.command({ type: "apps", sessionID })).choices?.length).toBe(1)
    expect((await c.command({ type: "windows", sessionID, appID: "11" })).choices?.length).toBe(2)
    const start = await c.command({ type: "start", sessionID, windowID: "123", mode: "auto" })
    expect(start.state.phase).toBe("active")
    expect((await c.command({ type: "preview", sessionID })).preview?.width).toBe(387)
    expect(JSON.stringify(states)).not.toContain("iVBOR")
    const access = c.access(sessionID, "turn", "auto")!
    const page = await access.run(signal, undefined, undefined, { find: "Next" })
    const click = {
      kind: "click",
      element: 1,
      variant: "invoke",
      purpose: "Next page",
      observationID: page.record!.afterID!,
    } as const
    const result = await access.run(signal, click)
    expect(result.record).toMatchObject({
      capture: "wgc",
      dispatch: "observed",
      outcome: "changed",
      approval: "approved",
      samples: 2,
    })
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain("Button Next")
    expect(JSON.stringify(result.record)).not.toContain("Next")
    expect((await c.command({ type: "pause", sessionID })).state.phase).toBe("paused")
    await rejects(access.run(signal, click))
    expect((await c.command({ type: "preview", sessionID })).preview).toBeUndefined()
  } finally {
    c.stop()
  }
})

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
  sealed class SlowButton : Button {
    public bool Armed;
    protected override void WndProc(ref Message message) {
      // Only the probe responds slowly to WM_GETOBJECT or WM_GETTEXT, once.
      if (Armed && (message.Msg == 0x003D || message.Msg == 0x000D)) {
        Armed = false;
        Thread.Sleep(1600); // 1.5s traversal budget, 2.5s pipe deadline
        Console.WriteLine("delayed");
      }
      base.WndProc(ref message);
    }
  }
  public static void Run() {
    if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero) throw new InvalidOperationException();
    var form = new Form { Text = "RedSpace capture smoke test", AutoScaleMode = AutoScaleMode.None,
      ClientSize = new Size(640, 320), BackColor = Color.Blue };
    var panel = new Panel { BackColor = Color.Yellow, Dock = DockStyle.Left, Width = 320 };
    panel.Controls.Add(new Button { Text = "Verify", Left = 20, Top = 12, Width = 100 });
    // Nest the probe between the two matches so enumerating the panel itself cannot stall the first hit.
    var middle = new Panel { Left = 122, Top = 12, Width = 26, Height = 23 };
    panel.Controls.Add(middle);
    var second = new Button { Text = "Verify", Left = 150, Top = 12, Width = 100, Enabled = false };
    panel.Controls.Add(second);
    panel.Controls.Add(new Button { Text = "Hidden", Left = 20, Top = 55, Visible = false });
    panel.Controls.Add(new TextBox { Left = 20, Top = 90, Text = "private field", AccessibleName = "private label" });
    panel.Controls.Add(new TextBox { Left = 150, Top = 90, PasswordChar = '*', Text = "secret", AccessibleName = "secret" });
    form.Controls.Add(panel);
    form.Shown += delegate {
      // The fixture is an ordinary visible window, even if a launcher supplied SW_HIDE.
      ShowWindow(form.Handle, 1);
      if (!IsWindowVisible(form.Handle)) throw new InvalidOperationException("Fixture is not visible.");
      form.Refresh();
      Console.WriteLine((uint)form.Handle.ToInt64());
      var reader = new Thread((ThreadStart)delegate {
        var command = Console.ReadLine();
        if (command == "slow") form.BeginInvoke((Action)delegate {
          second.Enabled = true;
          var probe = new SlowButton { Text = "Wait", Dock = DockStyle.Fill };
          middle.Controls.Add(probe);
          form.Refresh();
          probe.Armed = true;
          Console.WriteLine("slow");
        });
        if (command == "blank") form.BeginInvoke((Action)delegate {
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

function captureWindow() {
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
  return {
    child,
    events,
    close() {
      clearTimeout(timer)
      lines.close()
      child.kill()
    },
  }
}

function expectMiddleRGB(image: Pick<Frame, "fingerprint">, x: number, rgb: [number, number, number]) {
  const bytes = Buffer.from(image.fingerprint!, "base64")
  expect(bytes).toHaveLength(32 * 32 * 3)
  const i = (16 * 32 + x) * 3
  rgb.forEach((value, channel) => expect(Math.abs(bytes[i + channel] - value)).toBeLessThanOrEqual(2))
}

describe("native window capture", () => {
  test("fingerprint probes require the selected target, exact geometry and no encoded image", async () => {
    const probe = observe.replace("observe ", "probe ")
    const reply = frame.replace("frame|", "probe|").replace(png, "")
    const driver = await connectNative(
      () =>
        helper(
          ...setup,
          [observe, frame],
          [probe, reply],
          [probe, frame],
          [probe, reply.replace("||wgc", "|x|wgc")],
          [probe, reply.replace("0,0,600,800", "1,0,600,800")],
          [probe, reply.replace(fingerprint, "bad")],
          [probe, reply.replace(row, row.replace("123,", "124,"))],
          [observe, reply],
        ),
      () => {},
      signal,
    )
    try {
      await choose(driver)
      await rejects(driver.probe!("123", signal))
      await driver.observe("123", signal)
      await rejects(driver.probe!("124", signal))
      expect(await driver.probe!("123", signal)).toEqual({
        bounds,
        width: 600,
        height: 800,
        capture: "wgc",
        fingerprint,
      })
      for (let i = 0; i < 5; i++) await rejects(driver.probe!("123", signal))
      await rejects(driver.observe("123", signal))
    } finally {
      await driver.close()
    }
  })

  test("application policy stays in the trusted driver and binds the allowed PID + process lifetime", async () => {
    const identity = encode("C:\\Apps\\Notes.exe") + "," + encode("Example.Notes_Family!Notes")
    const denied = "14,334," + encode("Other") + "," + encode("C:\\Apps\\Other.exe") + ","
    const policy = parsePolicy('{"fallback":"deny","rules":[{"aumid":"Example.Notes_Family!Notes","cap":"plan"}]}')
    const driver = await connectNative(
      () => helper(["ready", "ready"], ["apps policy", apps + "," + identity + "|" + denied], ["list 11", list]),
      () => {},
      signal,
      5000,
      { policy, check() {} },
    )
    try {
      expect(await driver.apps(signal)).toEqual([{ id: "11", label: "Editor (11)", cap: "plan" }])
      await rejects(driver.windows("14", signal))
      const scoped = await driver.windows("11", signal)
      expect(scoped.map(({ cap }) => cap)).toEqual(["plan", "plan"])
      expect(JSON.stringify(scoped)).not.toMatch(/Example\.Notes|Notes\.exe/)
    } finally {
      await driver.close()
    }
  })

  test("local preview has its own bounded capture route; paged controls are tied to the newly observed frame", async () => {
    const identity = observe.slice(8)
    const preview = `frame|${row}|0,0,600,800|387|516|${fingerprint}|${screenshot(387, 516)}|print`
    const driver = await connectNative(
      () => helper(...setup, ["preview " + identity, preview], [controls + " 96", tree + "|+"], [observe, frame]),
      () => {},
      signal,
    )
    try {
      await choose(driver)
      await rejects(driver.observe("123", signal, undefined, true, 384))
      expect(await driver.preview!("123", signal)).toMatchObject({ width: 387, height: 516, capture: "print" })
      const page = await driver.observe("123", signal, undefined, true, 96)
      expect(page.controls?.length).toBe(4)
      expect(page.moreControls).toBe(true)
    } finally {
      await driver.close()
    }
  })

  test("requests controls only for explicit whole-window observations and preserves local evidence", async () => {
    const crop = `frame|${row}|0,0,300,400|300|400|${fingerprint}|${screenshot(300, 400)}|wgc`
    const driver = await connectNative(
      () =>
        helper(
          ...setup,
          [observe, frame],
          [controls, tree],
          [observe, frame],
          [observe + " 0,0,500,500", crop],
          [observe, frame],
        ),
      () => {},
      signal,
    )
    try {
      await choose(driver)
      expect((await driver.observe("123", signal)).controls).toBeUndefined()
      const result = await driver.observe("123", signal, undefined, true)
      expect(result.data).toBe(png)
      expect(result.capture).toBe("wgc")
      expect(result.controls).toEqual([
        { id: "7/-3", role: "Pane", name: "", x: 500, y: 499, enabled: true },
        { id: "7/1", parent: "7/-3", role: "Button", name, x: 0, y: 999, enabled: true },
        { id: "7/2", parent: "7/-3", role: "Button", name, x: 500, y: 499, enabled: false },
        { id: "7/-2147483648/2147483647", role: "Edit", name: "", x: 750, y: 25, enabled: true },
      ])
      const region = { x: 0, y: 0, width: 500, height: 500 }
      expect((await driver.observe("123", signal, region, true)).controls).toBeUndefined()
      expect((await driver.observe("123", signal, undefined, false)).controls).toBeUndefined()
    } finally {
      await driver.close()
    }
  })

  test("does not attach unavailable, malformed or stale control trees to a fresh screenshot", async () => {
    const missing = [
      "none",
      "error",
      "unsupported",
      "tree|" + row,
      tree.replace("-99,", "123,"),
      tree.replace(",333,", ",444,"),
      tree.replace("123,", "124,"),
      tree.replace(encode(title), encode("Another document")),
      tree.replace("Edit,,", "Edit," + encode("private") + ","),
    ]
    const driver = await connectNative(
      () =>
        helper(
          ...setup,
          ...missing.flatMap((value): Exchange[] => [
            [controls, value],
            [observe, frame],
          ]),
        ),
      () => {},
      signal,
    )
    try {
      await choose(driver)
      for (const _ of missing) {
        const image = await driver.observe("123", signal, undefined, true)
        expect(image.data).toBe(png)
        expect(image.controls).toBeUndefined()
      }
    } finally {
      await driver.close()
    }
  })

  test("rejects duplicate, ambiguous, unbounded or private tree data without exposing partial results", () => {
    const prefix = `tree|${row}|`
    const rows = (n: number, nested = false) =>
      Array.from({ length: n }, (_, i) => `${i},${nested && i > 0 ? i - 1 : ""},Pane,,500,499,1`).join("|")
    expect(parseTree(prefix + rows(96), row)).toHaveLength(96)
    expect(parseTree(prefix + rows(24, true), row)).toHaveLength(24)
    expect(parseTree(tree.replace(encode(name), encode("界".repeat(512))), row)?.[1].name).toHaveLength(512)
    for (const invalid of [
      prefix + rows(97),
      prefix + rows(25, true),
      tree.replace("7/2", "7/1"),
      tree.replace("7/1,7/-3", "7/1,7/2"),
      tree.replace("7/1,7/-3", "7/1,7/1"),
      tree.replace("Pane", "Edit"),
      tree.replace("Button", "Password"),
      tree.replace("Button", "Text"),
      tree.replace("7/1", "1/".repeat(64) + "1"),
      tree.replace("7/1", "-2147483649"),
      tree.replace("7/1", "1/0x10"),
      tree.replace("7/1", "1/-0"),
      tree.replace(encode(name), "not-base64"),
      tree.replace(encode(name), encode("x".repeat(513))),
      tree.replace("0,999,1", "0,1000,1"),
      tree.replace("0,999,1", "-1,999,1"),
      tree.replace("0,999,1", "0.1,999,1"),
      tree.replace("0,999,1", "0,999,true"),
      tree + ",extra",
    ])
      expect(parseTree(invalid, row)).toBeUndefined()
  })

  test("a hung UIA provider is killed before taking the authorized screenshot on a fresh helper", async () => {
    const first = helper(...setup, [controls, "stall"])
    let starts = 0
    let losses = 0
    const driver = await connectNative(
      () => (++starts === 1 ? first : helper([observe, frame])),
      () => {
        losses++
      },
      signal,
      1500,
    )
    try {
      await choose(driver)
      const image = await driver.observe("123", signal, undefined, true)
      expect(image.controls).toBeUndefined()
      expect(image.data).toBe(png)
      expect(first.killed).toBe(true)
      expect(starts).toBe(2)
      expect(losses).toBe(0)
    } finally {
      await driver.close()
    }
  })

  test("cancellation, lock, disappearing targets, protected windows and oversized trees do not proceed to capture", async () => {
    const first = helper(...setup, [controls, "stall"])
    let starts = 0
    let losses = 0
    const driver = await connectNative(
      () =>
        ++starts === 1
          ? first
          : helper([controls, "locked"], [controls, "gone"], [controls, "blocked"], [controls, "oversized tree"]),
      () => {
        losses++
      },
      signal,
    )
    try {
      await choose(driver)
      const abort = new AbortController()
      const capture = driver.observe("123", abort.signal, undefined, true)
      abort.abort()
      await rejects(capture, /取消/)
      expect(first.killed).toBe(true)
      expect(starts).toBe(1)
      await rejects(driver.observe("123", signal, undefined, true), /解锁/)
      await rejects(driver.observe("123", signal, undefined, true), /重新选择/)
      await rejects(driver.observe("123", signal, undefined, true), UnsupportedCapture)
      await rejects(driver.observe("123", signal, undefined, true), /无效数据/)
      expect(losses).toBe(1)
    } finally {
      await driver.close()
    }
  })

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
        capture: "wgc",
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
    const tiny = `frame|${row}|599,799,1,1|1|1|${fingerprint}|${screenshot(1, 1)}|wgc`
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
    const crop = `frame|${hd}|1347,540,385,540|385|540|${fingerprint}|${screenshot(385, 540)}|wgc`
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
            `frame|${hd}|960,540,1920,1080|1460|821|${fingerprint}|${screenshot(1460, 821)}|wgc`,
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
      frame.replace("|wgc", "|desktop"),
      frame.replace("|wgc", ""),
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
    "a slow native UIA subtree cannot turn two Verify buttons into a unique Plan guide",
    async () => {
      const { child, events, close } = captureWindow()
      const sessionID = "ses_slow_tree"
      const controller = createController(
        {
          publish: () => {},
          ask: async () => {
            throw new Error("unexpected approval")
          },
        },
        openDriver,
        async () => {
          throw new Error("Plan must not start an input watcher")
        },
      )
      try {
        const windowID = String((await events.next()).value)
        expect(windowID).toMatch(/^\d+$/)
        const appID = String(child.pid)
        await controller.command({ type: "apps", sessionID })
        const windows = await controller.command({ type: "windows", sessionID, appID })
        expect(windows.choices?.find((item) => item.id === windowID)?.label).toBe("RedSpace capture smoke test")
        const started = await controller.command({ type: "start", sessionID, windowID, mode: "plan" })
        expect(started.state.phase).toBe("active")
        const access = controller.access(sessionID, "turn", "plan")!
        const find = () => access.run(signal, undefined, undefined, { find: "Verify" })
        // Warm up the native host and confirm the ordinary tree fits before arming the delay.
        expect((await find()).record?.controls).toBe(2)
        child.stdin.write("slow\n")
        expect((await events.next()).value).toBe("slow")
        const partial = await find()
        expect(partial.frame?.moreControls).toBe(true)
        expect(partial.record?.controls).toBe(1)
        expect((await events.next()).value).toBe("delayed")
        expect(partial.output).not.toContain("The user clicks")
        const { preview } = await controller.command({ type: "preview", sessionID })
        expect(preview).toBeDefined()
        expect(preview?.point).toBeUndefined()
        const complete = await find()
        expect(complete.frame?.moreControls).toBeUndefined()
        expect(complete.record?.controls).toBe(2)
      } finally {
        controller.stop()
        close()
      }
    },
    30_000,
  )

  test.if(process.platform === "win32" && process.arch === "x64")(
    "native smoke test captures only a synthetic Windows Forms window",
    async () => {
      const { child, events, close } = captureWindow()
      try {
        const id = String((await events.next()).value)
        expect(id).toMatch(/^\d+$/)
        const driver = await openDriver(() => {}, signal)
        try {
          const pid = String(child.pid)
          expect((await driver.apps(signal)).some((app) => app.id === pid)).toBe(true)
          const target = (await driver.windows(pid, signal)).find((item) => item.id === id)
          expect(target?.label).toBe("RedSpace capture smoke test")
          await driver.highlight!(id, signal)
          const image = await driver.observe(id, signal)
          expect(image.bounds).toBe(target!.bounds)
          const probe = await driver.probe!(id, signal)
          expect(probe).toMatchObject({
            width: image.width,
            height: image.height,
            bounds: image.bounds,
            capture: image.capture,
          })
          expect(probe.fingerprint.length).toBe(4096)
          expect("data" in probe).toBe(false)
          expectMiddleRGB(probe, 8, [255, 255, 0])
          expectMiddleRGB(probe, 24, [0, 0, 255])
          expect(image.width).toBeGreaterThan(100)
          expect(image.mime).toBe("image/png")
          expect(["wgc", "print"]).toContain(image.capture!)
          if (process.env.REDSPACE_CUA_REQUIRE_WGC === "1") expect(image.capture).toBe("wgc")
          const preview = await driver.preview!(id, signal)
          expect(preview.capture).toBe(image.capture)
          expect(preview.width * preview.height).toBeLessThanOrEqual(200_000)
          expect(preview.controls).toBeUndefined()
          expectMiddleRGB(image, 8, [255, 255, 0])
          expectMiddleRGB(image, 24, [0, 0, 255])
          expect(image.controls).toBeUndefined()
          const { controls } = await driver.observe(id, signal, undefined, true)
          const buttons = controls?.filter((item) => item.role === "Button" && item.name === "Verify") ?? []
          expect(buttons).toHaveLength(2)
          expect(buttons[0].id).not.toBe(buttons[1].id)
          expect(buttons.find((item) => item.enabled)!.x).toBeLessThan(buttons.find((item) => !item.enabled)!.x)
          expect(buttons.every((item) => item.x < 500 && item.y < 500)).toBe(true)
          expect(controls?.filter((item) => item.role === "Edit").map((item) => item.name)).toEqual([""])
          expect(controls?.some((item) => /Hidden|private|secret/.test(item.name))).toBe(false)
          const [, , width, height] = image.bounds.split(",").map(Number)
          for (const x of [200, 700]) {
            const part = await driver.observe(id, signal, { x, y: 500, width: 100, height: 100 }, true)
            expect(part.controls).toBeUndefined()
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
        close()
      }
    },
    30_000,
  )
})
