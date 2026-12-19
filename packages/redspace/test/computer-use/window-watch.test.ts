import { fixtureWire } from "./fixture-wire"
import { fixtureEvidence } from "./fixture-evidence"
// Async assert lets Windows service the child pipe before matching a rejection.
import { rejects } from "node:assert/strict"
import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { win32 } from "node:path"
import { createInterface } from "node:readline"
import { resolveAction } from "../../src/computer-use/actions"
import { controlList, matchesElement } from "../../src/computer-use/controls"
import { openDriver } from "../../src/computer-use/native-driver"
import { monitorWindow, watchWindow } from "../../src/computer-use/window-watch"

// Exercise the actual pipe protocol, polling, failure and teardown with a local process.
function observer(...replies: (string | [command: string, reply: string])[]) {
  return spawn(
    process.execPath,
    [
      "-e",
      `const input = require("node:readline").createInterface({ input: process.stdin })
        const replies = ${JSON.stringify(replies)}
        ${fixtureWire("watch")}
        input.on("line", raw => receive(raw, line => {
          if (count === 1 && line !== "watch 123") process.exit(2)
          if (count === 1 || line === "check") line = ""
          const entry = replies[0]
          if (Array.isArray(entry) && line === "") {
            process.stdout.write(respond("ok") + "\\n")
            return
          }
          replies.shift()
          const [expected, reply] = Array.isArray(entry) ? entry : ["", entry ?? "ok"]
          if (line !== expected) process.exit(3)
          if (reply === "exit") process.exit(1)
          if (reply !== "stall") process.stdout.write(respond(reply) + "\\n")
        }))`,
    ],
    { stdio: "pipe" },
  )
}

describe("single-window intervention watcher", () => {
  const action = { kind: "click" as const, x: 2, y: 4, width: 100, height: 100 }
  const bounds = "0,0,100,100,17,19,VGVzdA==,333,Q2xhc3M=,96"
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

  test("text input keeps verified, unchanged, unknown and rejected results distinct", async () => {
    const proof = "control|42/90|Edit||0|1|1|"
    const command = "send type " + bounds + " " + proof + " QQ=="
    const child = observer(
      "ok",
      ["focus", proof],
      [command, "matched"],
      [command, "unchanged"],
      [command, "sent"],
      [command, "rejected"],
    )
    const watch = await monitorWindow(child, "123", () => {}, new AbortController().signal)
    try {
      const edit = await watch.inspect()
      const type = () => watch.dispatch({ kind: "type", text: "A" }, bounds, edit)
      expect(await type()).toBe("matched")
      expect(await type()).toBe("unchanged")
      expect(await type()).toBe(true)
      expect(await type()).toBe(false)
    } finally {
      watch()
    }
  })

  test("selection keys require verified results and preserve an explicit refusal", async () => {
    const proof = "control|42/90|Edit||0|1|1|"
    const sendKey = "send key " + bounds + " " + proof + " "
    const child = observer(
      "ok",
      ["focus", proof],
      [sendKey + "Ctrl+A", "matched"],
      [sendKey + "Shift+ArrowLeft", "matched"],
      [sendKey + "Shift+ArrowRight", "rejected"],
    )
    const watch = await monitorWindow(child, "123", () => {}, new AbortController().signal)
    try {
      const edit = await watch.inspect()
      const select = (key: string) => watch.dispatch({ kind: "key", key }, bounds, edit)
      expect(await select("Ctrl+A")).toBe("matched")
      expect(await select("Shift+ArrowLeft")).toBe("matched")
      expect(await select("Shift+ArrowRight")).toBe(false)
    } finally {
      watch()
    }
  })

  test.each([
    ["ArrowLeft", "matched"],
    ["Ctrl+A", "sent"],
    ["Shift+ArrowLeft", "unchanged"],
    ["Shift+ArrowRight", "sent"],
  ])("%s rejects the unrelated response %s", async (key, reply) => {
    const proof = "control|42/90|Edit||0|1|1|"
    const paused: string[] = []
    const child = observer("ok", ["focus", proof], ["send key " + bounds + " " + proof + " " + key, reply])
    const watch = await monitorWindow(child, "123", (reason) => paused.push(reason), new AbortController().signal)
    try {
      const edit = await watch.inspect()
      await rejects(watch.dispatch({ kind: "key", key }, bounds, edit), /监视失效/)
      expect(paused).toHaveLength(1)
    } finally {
      watch()
    }
  })

  test.each(["ok", "matched", "unchanged"])("a click cannot accept an unrelated response %s", async (reply) => {
    const paused: string[] = []
    const watch = await monitorWindow(
      observer("ok", [send, reply]),
      "123",
      (s) => paused.push(s),
      new AbortController().signal,
    )
    try {
      await rejects(watch.dispatch(action, bounds, undefined), /监视失效/)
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

  test("state evidence round trips in the exact control proof including zero and false", async () => {
    const point = "point 2 4 100 100"
    const proof = "control|42/9|CheckBox||0|1|0|42/-25|0|0|"
    const child = observer(
      "ok",
      [point, proof],
      ["send click " + bounds + " " + proof + " 2 4 100 100", "sent"],
      [point, "control|42/9|CheckBox||0|1|0|42/-25|12.000001|1|"],
      [point, "control|42/12|TabItem||0|1|0|42/-25|100||0"],
      ["focus", "control|42/12|TabItem||0|1|1||||1"],
    )
    const watch = await monitorWindow(child, "123", () => {}, new AbortController().signal)
    try {
      const before = await watch.inspect(action)
      expect(before).toMatchObject({ scrollID: "42/-25", scrollPercent: 0, checked: false })
      expect(before?.selected).toBeUndefined()
      expect(await watch.dispatch(action, bounds, before)).toBe(true)
      expect(await watch.inspect(action)).toMatchObject({ scrollPercent: 12.000001, checked: true })
      expect(await watch.inspect(action)).toMatchObject({ scrollPercent: 100, selected: false })
      expect(await watch.inspect()).toMatchObject({ selected: true })
    } finally {
      watch()
    }
  })

  test.each(["|20||", "42|101||", "42|-1||", "42|NaN||", "42|1e1||", "42|0.0000001||", "42||2|", "42|||yes", "42|1|0"])(
    "invalid control state pauses the watcher %s",
    async (state) => {
      const paused: string[] = []
      const watch = await monitorWindow(
        observer("ok", ["point 2 4 100 100", "control|42/9|TabItem||0|1|0|" + state]),
        "123",
        (s) => paused.push(s),
        new AbortController().signal,
      )
      try {
        await rejects(watch.inspect(action), /监视失效/)
        expect(paused).toHaveLength(1)
      } finally {
        watch()
      }
    },
  )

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
        await rejects(watch.inspect({ x: value, y: 2, width: 8, height: 8 }), /坐标无效/)
      }
      await rejects(watch.inspect({ x: 0, y: 0, width: 1, height: 0 }), /坐标无效/)
      expect(await watch.inspect()).toBeUndefined()
    } finally {
      watch()
    }
  })

  for (const invalid of [
    "ok",
    "control",
    "control|42/2|Edit||0|1|0|",
    "control|42/2|Edit|YWJj|1|1|1|",
    "control|42/2|Edit||1|1|1|||0|",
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
        await rejects(watch.inspect(), /监视失效/)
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
      await rejects(watch.inspect({ x: 1, y: 2, width: 3, height: 4 }), /用户正在操作/)
      await rejects(watch.check(), /用户正在操作/)
    } finally {
      watch()
    }
  })

  test("a blocked window overrides dispatch results and cancels subsequent checks", async () => {
    const paused: string[] = []
    const watch = await monitorWindow(
      observer("ok", [send, "blocked"]),
      "123",
      (reason) => paused.push(reason),
      new AbortController().signal,
    )
    try {
      await rejects(watch.dispatch(action, bounds, undefined), /弹窗/)
      await rejects(watch.check(), /弹窗/)
      expect(paused).toHaveLength(1)
    } finally {
      watch()
    }
  })

  test.if(process.platform === "win32")(
    "Windows PowerShell loads the native probe and rejects a nonexistent HWND",
    async () => {
      const controller = new AbortController()
      try {
        await rejects(
          watchWindow("4294967295", () => {}, controller.signal),
          /目标窗口/,
        )
      } finally {
        controller.abort()
      }
    },
    15000,
  )

  test("rejects invalid handles before starting a host process", async () => {
    for (const value of ["", "0", "011", "-1", "123\n\n", "0x55", "4294967296", "123;exit"]) {
      await rejects(
        watchWindow(value, () => {}, new AbortController().signal),
        /无效的窗口 ID/,
      )
    }
  })

  test("failed initialization never grants a lease or fires an active lease callback", async () => {
    const paused: string[] = []
    await rejects(
      monitorWindow(observer("gone"), "123", (s) => paused.push(s), new AbortController().signal),
      /目标窗口/,
    )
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
      await rejects(watch.check(), /用户正在操作/)
      await rejects(watch.check(), /用户正在操作/)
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
      await rejects(watch.check(), /目标窗口/)
    } finally {
      watch()
    }
  })

  for (const reply of ["exit", "failed", "unexpected", "stall"]) {
    test("monitor failure requests revocation once: " + reply, async () => {
      const stops: string[] = []
      const watch = await monitorWindow(
        observer("ok", reply),
        "123",
        (_reason, action) => stops.push(action ?? "pause"),
        new AbortController().signal,
        200,
      )
      try {
        await rejects(watch.check(), /监视失效/)
        expect(stops).toEqual(["revoke"])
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
    await rejects(check, /已关闭/)
    await rejects(watch.check(), /已关闭/)
    expect(child.killed).toBe(true)
    expect(paused).toEqual([])
  })

  test("cancellation during startup prevents registration", async () => {
    const controller = new AbortController()
    const child = observer("stall")
    const watch = monitorWindow(child, "123", () => {}, controller.signal)
    controller.abort()
    await rejects(watch, /已关闭/)
    expect(child.killed).toBe(true)
  })
})

// The fixture creates the only two windows involved. The popup leaves its owner enabled.
const popupFixture = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies 'System.dll','System.Drawing.dll','System.Windows.Forms.dll' -TypeDefinition @'
using System;
using System.Drawing;
using System.Threading;
using System.Windows.Forms;
using System.Runtime.InteropServices;
public static class RedSpacePopupFixture {
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  sealed class Popup : Form { protected override bool ShowWithoutActivation { get { return true; } } }
  public static void Run() {
    if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero) throw new InvalidOperationException();
    Application.EnableVisualStyles();
    var form = new Form { Text = "RedSpace watcher fixture", AutoScaleMode = AutoScaleMode.None,
      ClientSize = new Size(320, 160), BackColor = Color.Beige };
    var box = new CheckBox { Left = 20, Top = 20, Text = "Show grid", Checked = true };
    var first = new Button { Left = 20, Top = 72, Width = 110, Height = 40, Text = "Preview" };
    var second = new Button { Left = 180, Top = 72, Width = 110, Height = 40, Text = "Preview" };
    int clicks = 0;
    first.Click += delegate { clicks++; };
    second.Click += delegate { clicks++; };
    form.Controls.AddRange(new Control[] { box, first, second });
    form.Shown += delegate {
      // The fixture is an ordinary visible window, even if a launcher supplied SW_HIDE.
      ShowWindow(form.Handle, 1);
      if (!IsWindowVisible(form.Handle)) throw new InvalidOperationException("Fixture is not visible.");
      var p = box.PointToScreen(new Point(6, box.Height / 2));
      Console.WriteLine(String.Join(" ", (uint)form.Handle.ToInt64(), p.X - form.Left, p.Y - form.Top, form.Width, form.Height));
      var thread = new Thread(new ThreadStart(delegate {
        if (Console.ReadLine() != "swap") return;
        form.BeginInvoke(new Action(delegate {
          var left = first.Left;
          first.Left = second.Left;
          second.Left = left;
          form.Refresh();
          Console.WriteLine("swapped");
        }));
        if (Console.ReadLine() != "popup") return;
        form.BeginInvoke(new Action(delegate {
          Console.WriteLine("clicks " + clicks);
          new Popup { Text = "Owned popup" }.Show(form);
        }));
      }));
      thread.IsBackground = true;
      thread.Start();
    };
    Application.Run(form);
  }
}
'@
[RedSpacePopupFixture]::Run()
`

test.if(process.platform === "win32" && process.arch === "x64" && process.env.REDSPACE_CUA_WINDOWS_SMOKE === "1")(
  "Windows watcher reads check state, rejects swapped lookalike buttons and pauses on an owned popup",
  async () => {
    const cwd = win32.join(process.env.SystemRoot!, "System32")
    const exe = win32.join(cwd, "WindowsPowerShell", "v1.0", "powershell.exe")
    const child = spawn(exe, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Sta", "-Command", popupFixture], {
      cwd,
      windowsHide: false,
      timeout: 35_000,
    })
    const lifetime = new AbortController()
    const paused = Promise.withResolvers<string>()
    const close = () => {
      lifetime.abort()
      paused.resolve("fixture stopped")
    }
    child.on("error", close)
    child.on("exit", close)
    child.stderr.resume()
    const lines = createInterface({ input: child.stdout })
    const events = lines[Symbol.asyncIterator]()
    let driver: Awaited<ReturnType<typeof openDriver>> | undefined
    try {
      const ready = (await events.next()).value
      expect(ready).toMatch(/^\d+ \d+ \d+ \d+ \d+$/)
      const [id, x, y, width, height] = String(ready).split(" ").map(Number)
      const watch = await watchWindow(String(id), paused.resolve, lifetime.signal)
      const evidence = await watch.inspect({ x, y, width, height })
      if (!evidence) await fixtureEvidence(exe, child.pid, String(id), x, y)
      expect(evidence).toMatchObject({ role: "CheckBox", checked: true })
      // Bind the capture process to the same fixture, never a similarly named window.
      const signal = lifetime.signal
      driver = await openDriver(close, signal)
      const pid = String(child.pid)
      expect((await driver.apps(signal)).some((app) => app.id === pid)).toBe(true)
      const target = (await driver.windows(pid, signal)).find((item) => item.id === String(id))
      expect(target?.label).toBe("RedSpace watcher fixture")
      const frame = await driver.observe(String(id), signal, undefined, true)
      const buttons = controlList(frame.controls, "preview").controls
      expect(buttons).toHaveLength(2)
      expect(buttons[0].id).not.toBe(buttons[1].id)
      const action = resolveAction(
        { kind: "click", element: 1, observationID: "fixture", purpose: "Preview" },
        { ...frame, controls: buttons },
      )
      if (action.kind !== "click") throw Error("Expected a fixture click")
      const prior = await watch.inspect(action)
      expect(matchesElement(buttons[0], prior)).toBe(true)

      // The pixels and labels stay unchanged, but the control at this position is different.
      child.stdin.write("swap\n")
      expect((await events.next()).value).toBe("swapped")
      const swapped = await watch.inspect(action)
      expect(matchesElement(buttons[0], swapped)).toBe(false)
      expect(matchesElement(buttons[1], swapped)).toBe(true)
      expect(await watch.dispatch(action, frame.bounds, prior)).toBe(false)
      child.stdin.write("popup\n")
      expect((await events.next()).value).toBe("clicks 0")
      expect(await paused.promise).toContain("弹窗")
    } finally {
      close()
      lines.close()
      child.kill()
      await driver?.close()
    }
  },
  45_000,
)
