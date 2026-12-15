import { fixtureEvidence } from "./fixture-evidence"
import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { win32 } from "node:path"
import { createInterface } from "node:readline"
import { nativeKeys } from "../../src/computer-use/actions"
import { openDriver } from "../../src/computer-use/native-driver"
import { encodeAction, inputSource, type NativeAction } from "../../src/computer-use/native-input"
import { watchWindow, type ControlEvidence } from "../../src/computer-use/window-watch"

const bounds = "-100,0,100,100,17,19,VGVzdA=="
const control: ControlEvidence = {
  id: "42/9/-1",
  role: "Edit",
  name: "搜索",
  password: false,
  enabled: true,
  focused: true,
}
const click = { kind: "click", x: 4, y: 2, width: 5, height: 3 } as const
const type = { kind: "type", text: "测试" } as const
const scroll = { ...click, kind: "scroll", delta: 1 } as const

test("captions and literal text are data even when they look like shell code", () => {
  const text = "赤红 ' @$(Get-Date) | ~; <# $ENV:PATH #>"
  const label = "Search\n|\r @' \t"
  const line = encodeAction({ kind: "type", text }, bounds, { ...control, name: label })
  expect(line).toMatch(/^[\x20-\x7e]+$/)
  const fields = line.split(" ")
  expect(fields).toHaveLength(5)
  expect(fields[3]).toBe(["control", control.id, "Edit", Buffer.from(label).toString("base64"), 0, 1, 1, ""].join("|"))
  expect(Buffer.from(fields[4], "base64").toString()).toBe(text)
  expect(line).not.toContain("Get-Date")
})

test("window, control, text and key arguments cannot inject protocol commands", () => {
  for (const value of ["", bounds + "\nfocus", bounds + " |", bounds + "\0"])
    expect(() => encodeAction(click, value, undefined)).toThrow()
  for (const part of [{ id: "1|2" }, { role: "Edit\nfocus" }, { scrollID: "1 2" }])
    expect(() => encodeAction(type, bounds, { ...control, ...part })).toThrow()
  for (const text of ["", "a".repeat(257), "\0", "\u2028", "\u202e", "x\ry", "z\n", "\ud800", "🐟"]) {
    expect(() => encodeAction({ kind: "type", text }, bounds, control)).toThrow()
  }
  for (const key of ["Escape", "Ctrl+S", "Delete", "Enter\n", "F11", "A"]) {
    expect(() => encodeAction({ kind: "key", key }, bounds, control)).toThrow()
  }
  for (const key of nativeKeys) {
    expect(encodeAction({ kind: "key", key }, bounds, control).endsWith(" " + key)).toBe(true)
    expect(inputSource).toContain('case "' + key + '":')
  }
})

test("only a click may use an approved coordinate without control evidence", () => {
  expect(encodeAction(click, bounds, undefined)).toBe("send click " + bounds + " none 4 2 5 3")
  for (const action of [type, scroll, { kind: "key", key: "Enter" }] as NativeAction[]) {
    expect(() => encodeAction(action, bounds, undefined)).toThrow()
  }
  for (const point of [{ x: -1 }, { y: 3 }, { x: 5 }, { width: 0 }, { height: 3.5 }, { x: NaN }]) {
    expect(() => encodeAction({ ...click, ...point }, bounds, undefined)).toThrow()
  }
  for (const field of [{ password: true }, { enabled: false }]) {
    expect(() => encodeAction(click, bounds, { ...control, ...field })).toThrow()
    expect(() => encodeAction(type, bounds, { ...control, ...field })).toThrow()
  }
  for (const field of [{ focused: false }, { role: "Button" }])
    expect(() => encodeAction(type, bounds, { ...control, ...field })).toThrow()
})

test("scroll requires a scrollable ancestor and a single small or large step", () => {
  expect(() => encodeAction(scroll, bounds, control)).toThrow()
  const evidence = { ...control, scrollID: "42/9" }
  for (const delta of [-2, -1, 1, 2]) {
    expect(encodeAction({ ...scroll, delta }, bounds, evidence)).toEndWith("|42/9 4 2 5 3 " + delta)
  }
  for (const delta of [-3, 0, 1.5, 3, Infinity])
    expect(() => encodeAction({ ...scroll, delta }, bounds, evidence)).toThrow()
})

test("dispatch binds optional control state exactly, including zero, false and missing evidence", () => {
  const item = { ...control, role: "CheckBox", scrollID: "42/9" }
  for (const scrollPercent of [0, 0.000001, 25.555555, 100]) {
    expect(encodeAction(scroll, bounds, { ...item, scrollPercent })).toEndWith(`|42/9|${scrollPercent}|| 4 2 5 3 1`)
  }
  expect(encodeAction(click, bounds, { ...item, checked: false })).toEndWith("|42/9||0| 4 2 5 3")
  expect(encodeAction(click, bounds, { ...control, role: "TabItem", selected: true })).toEndWith("||||1 4 2 5 3")
  expect(() => encodeAction(click, bounds, { ...control, scrollPercent: 30 })).toThrow()
  for (const scrollPercent of [-1, 100.01, NaN, Infinity, 0.0000009])
    expect(() => encodeAction(scroll, bounds, { ...item, scrollPercent })).toThrow()
})

// Windows integration exercise for a dedicated interactive desktop. Only this
// process's own test fixture is selected. Never select the first discovered window.
const fixture = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies 'System.dll','System.Drawing.dll','System.Windows.Forms.dll' -TypeDefinition @'
using System;
using System.Drawing;
using System.Windows.Forms;
using System.Runtime.InteropServices;
public static class RedSpaceInputFixture {
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  public static void Run() {
    if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero) throw new InvalidOperationException();
    Application.EnableVisualStyles();
    var form = new Form { Text = "RedSpace CUA test " + System.Diagnostics.Process.GetCurrentProcess().Id,
      ClientSize = new Size(440, 200), AutoScaleMode = AutoScaleMode.None, BackColor = Color.Beige };
    var edit = new TextBox { Left = 15, Top = 20, Width = 300, AccessibleName = "Search", Text = "LxyR" };
    var button = new Button { Left = 40, Top = 80, Width = 150, Height = 50, Text = "Count" };
    form.Controls.Add(edit);
    form.Controls.Add(button);
    int clicks = 0;
    button.Click += delegate {
      form.BackColor = Color.Aqua;
      edit.Focus();
      edit.Select(1, 2);
      form.Refresh();
      Console.WriteLine("clicked " + (++clicks));
    };
    edit.KeyPress += delegate(object sender, KeyPressEventArgs e) {
      if (edit.Text == "LR\u8d64R" && (e.KeyChar == 'R' || e.KeyChar == '\u8d64')) {
        e.Handled = true;
        Console.WriteLine("ignored");
      }
      if (e.KeyChar == '!') e.KeyChar = '?';
      if (e.KeyChar == '#') {
        e.Handled = true;
        if (button.Focus()) Console.WriteLine("focus moved");
      }
    };
    edit.TextChanged += delegate {
      if (edit.Text == "LR\u8d64R") Console.WriteLine("replaced");
      if (edit.Text == "LR\u8d64ZR") Console.WriteLine("inserted");
      if (edit.Text == "LR\u8d64Z?R") Console.WriteLine("transformed");
    };
    form.Shown += delegate {
      // The fixture is an ordinary visible window, even if a launcher supplied SW_HIDE.
      ShowWindow(form.Handle, 1);
      if (!IsWindowVisible(form.Handle)) throw new InvalidOperationException("Fixture is not visible.");
      edit.Focus();
      var p = button.PointToScreen(new Point(button.Width/2,button.Height/2));
      Console.WriteLine(String.Join(" ", (uint)form.Handle.ToInt64(), p.X - form.Left, p.Y - form.Top));
    };
    Application.Run(form);
  }
}
'@
[RedSpaceInputFixture]::Run()
`

test.if(process.platform === "win32" && process.arch === "x64" && process.env.REDSPACE_CUA_WINDOWS_SMOKE === "1")(
  "native helper verifies Unicode edits and detects ignored repeats, transformed input and lost focus",
  async () => {
    const cwd = win32.join(process.env.SystemRoot!, "System32")
    const exe = win32.join(cwd, "WindowsPowerShell", "v1.0", "powershell.exe")
    const child = spawn(exe, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Sta", "-Command", fixture], {
      cwd,
      windowsHide: false,
      timeout: 40_000,
    })
    const lifetime = new AbortController()
    const signal = lifetime.signal
    const close = () => lifetime.abort()
    child.on("error", close)
    child.on("exit", close)
    child.stderr.resume()
    const reader = createInterface({ input: child.stdout })
    const events = reader[Symbol.asyncIterator]()
    const timer = setTimeout(() => {
      close()
      child.kill()
    }, 38_000)
    let driver: Awaited<ReturnType<typeof openDriver>> | undefined
    try {
      const ready = (await events.next()).value
      expect(ready).toMatch(/^\d+ \d+ \d+$/)
      const [id, x, y] = String(ready).split(" ")
      driver = await openDriver(close, signal)
      const pid = String(child.pid)
      expect((await driver.apps(signal)).some((app) => app.id === pid)).toBe(true)
      const candidate = (await driver.windows(pid, signal)).find((item) => item.id === id)
      expect(candidate?.label).toBe("RedSpace CUA test " + pid)
      const watch = await watchWindow(id, close, signal)
      const before = await driver.observe(id, signal)
      const point = { ...click, width: before.width, height: before.height, x: Number(x), y: Number(y) }
      const evidence = await watch.inspect(point)
      if (!evidence) await fixtureEvidence(exe, child.pid, id, point.x, point.y)
      expect(evidence?.role).toBe("Button")
      const wrong = before.bounds.split(",")
      wrong[0] = String(Number(wrong[0]) + 1)
      expect(await watch.dispatch(point, wrong.join(","), evidence)).toBe(false)
      expect(await watch.dispatch(point, before.bounds, evidence)).toBe(true)
      expect((await events.next()).value).toBe("clicked 1")
      const after = await driver.observe(id, signal)
      expect(after.data === before.data).toBe(false)
      const field = await watch.inspect()
      if (!field) await fixtureEvidence(exe, child.pid, id, point.x, point.y)
      expect(field?.role).toBe("Edit")
      expect(JSON.stringify(field)).not.toContain("LxyR")
      const typeText = (text: string) => watch.dispatch({ kind: "type", text }, after.bounds, field)
      expect(await typeText("R赤")).toBe("matched")
      expect((await events.next()).value).toBe("replaced")
      expect(await typeText("R赤")).toBe("unchanged")
      expect((await events.next()).value).toBe("ignored")
      expect((await events.next()).value).toBe("ignored")
      expect(await typeText("Z")).toBe("matched")
      expect((await events.next()).value).toBe("inserted")
      expect(await typeText("!")).toBe(true)
      expect((await events.next()).value).toBe("transformed")
      expect(await watch.inspect()).toEqual(field)
      expect(await typeText("#")).toBe(false)
      expect((await events.next()).value).toBe("focus moved")
    } finally {
      clearTimeout(timer)
      close()
      reader.close()
      child.kill()
      await driver?.close()
    }
  },
  45_000,
)
