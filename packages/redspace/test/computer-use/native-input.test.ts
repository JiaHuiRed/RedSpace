import { fixtureEvidence } from "./fixture-evidence"
import { rejects } from "node:assert/strict"
import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { win32 } from "node:path"
import { createInterface } from "node:readline"
import { approval, describe, nativeKeys, resolveAction, type Request } from "../../src/computer-use/actions"
import { openDriver } from "../../src/computer-use/native-driver"
import { encodeAction, inputSource, type NativeAction } from "../../src/computer-use/native-input"
import { watchWindow, type ControlEvidence } from "../../src/computer-use/window-watch"

const bounds = "-100,0,100,100,17,19,VGVzdA==,333,Q2xhc3M=,96"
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

test("guarded Enter requires a focused Edit and has no ordinary key fallback", () => {
  const draft = { ...type, guardEnter: true } as const
  const submit = { kind: "key", key: "Enter", guardEnter: true } as const
  expect(encodeAction(draft, bounds, control)).toStartWith("send draft ")
  expect(encodeAction(submit, bounds, control)).toStartWith("send submit ")
  expect(() => encodeAction({ ...draft, replace: true }, bounds, control)).toThrow()
  expect(() => encodeAction({ ...submit, key: "Tab" }, bounds, control)).toThrow()
  for (const action of [draft, submit])
    for (const extra of [{ focused: false }, { role: "Document" }, { password: true }, { enabled: false }])
      expect(() => encodeAction(action, bounds, { ...control, ...extra })).toThrow()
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

test("only a single click may use an approved coordinate without control evidence", () => {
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

test("a numbered target uses only this frame's enabled controls and the same coordinate scale as a point", () => {
  const args = { kind: "click", purpose: "Inspect", observationID: "frame" } as const
  const element = { ...control, x: 999, y: 500 }
  const frame = { width: 1201, height: 801, controls: [{ ...element, x: 0 }, element] }
  const expected = { kind: "click", x: 1200, y: 400, width: 1201, height: 801 } as const
  expect(resolveAction({ ...args, x: 999, y: 500 }, frame)).toEqual(expected)
  expect(resolveAction({ ...args, x: 1200, y: 400, space: "pixel" }, frame)).toEqual(expected)
  for (const x of [1201, -1, 2.5]) expect(() => resolveAction({ ...args, x, y: 400, space: "pixel" }, frame)).toThrow()
  expect(() => resolveAction({ ...args, x: 1200, y: 400 }, frame)).toThrow()
  expect(resolveAction({ ...args, element: 2, variant: "single" }, frame)).toEqual(expected)
  expect(resolveAction({ ...args, element: 1, variant: "double" }, frame)).toEqual({
    ...expected,
    x: 0,
    variant: "double",
  })
  for (const n of [0, -1, 1.5, NaN, 3]) expect(() => resolveAction({ ...args, element: n }, frame)).toThrow()
  for (const point of [{ x: 0 }, { y: 0 }, { x: 0, y: 0 }])
    expect(() => resolveAction({ ...args, element: 1, ...point }, frame)).toThrow()
  const numbered = { ...args, element: 1 }
  expect(() => resolveAction(numbered, { width: 1, height: 1 })).toThrow()
  for (const bad of [{ enabled: false }, { x: -1 }, { y: 1000 }, { y: 2.1 }])
    expect(() => resolveAction(numbered, { ...frame, controls: [{ ...element, ...bad }] })).toThrow()
  for (const variant of ["middle", "right\nfocus", "double 2", null, false]) {
    expect(() => resolveAction({ ...numbered, variant } as Request, frame)).toThrow()
    expect(() => encodeAction({ ...click, variant } as NativeAction, bounds, control)).toThrow()
  }
})

test("semantic actions are exact, explicit and never borrow Auto or a remembered edit", () => {
  const button = { ...control, role: "Button", name: "Next page" }
  const invoke = { ...click, variant: "invoke" as const }
  const replace = { ...type, replace: true }
  for (const mode of ["auto", "redmind"] as const) {
    expect(approval(mode, invoke, button, "next", "notes")).toBe("ask")
    expect(approval(mode, replace, control, "find", "notes")).toBe("ask")
    expect(approval(mode, invoke, control, "find", "notes")).toBe("deny")
    expect(approval(mode, replace, { ...control, password: true }, "find", "notes")).toBe("deny")
  }
  expect(encodeAction(invoke, bounds, button)).toEndWith(" invoke")
  expect(encodeAction(replace, bounds, control)).toStartWith("send replace ")
  const point = { kind: "click", purpose: "read", observationID: "frame", variant: "invoke" } as const
  expect(() => resolveAction({ ...point, x: 1, y: 2 }, click)).toThrow()
  expect(() => resolveAction({ ...point, element: 1 }, { ...click, controls: [{ ...control, x: 1, y: 2 }] })).toThrow()
  expect(() => encodeAction(invoke, bounds, control)).toThrow()
  expect(() => encodeAction(replace, bounds, { ...control, role: "Document" })).toThrow()
})

test("right and double clicks require control proof and confirmation even for safe navigation", () => {
  const nav = { ...control, role: "Button", name: "Back" }
  expect(encodeAction({ ...click, variant: "single" }, bounds, undefined)).toBe(encodeAction(click, bounds, undefined))
  for (const variant of ["double", "right"] as const) {
    const action = { ...click, variant }
    expect(describe(action)).toContain(variant === "double" ? "左键双击" : "右键单击")
    expect(encodeAction(action, bounds, nav)).toBe(encodeAction(click, bounds, nav) + " " + variant)
    expect(approval("plan", action, nav, "read", "doc")).toBe("deny")
    for (const mode of ["redmind", "auto"] as const) {
      expect(approval(mode, click, nav, "read", "doc")).toBe("allow")
      expect(approval(mode, action, nav, "read", "doc")).toBe("ask")
      for (const evidence of [undefined, { ...nav, password: true }, { ...nav, enabled: false }]) {
        expect(approval(mode, action, evidence, "read", "doc")).toBe("deny")
        expect(() => encodeAction(action, bounds, evidence)).toThrow()
      }
    }
  }
})

test("only the three selection operations are accepted and always require an approved focused Edit", () => {
  const request = { kind: "key", purpose: "Select", observationID: "frame" } as const
  const allowed = ["Ctrl+A", "Shift+ArrowLeft", "Shift+ArrowRight"] as const
  expect(nativeKeys.filter((key) => key.includes("+"))).toEqual([...allowed])
  for (const key of allowed) {
    const action = resolveAction({ ...request, key }, click)
    expect(describe(action)).toContain(key)
    expect(encodeAction(action, bounds, control)).toEndWith(" " + key)
    expect(approval("plan", action, control, "select", "doc")).toBe("deny")
    for (const mode of ["auto", "redmind"] as const) {
      expect(approval(mode, action, control, "select", "doc")).toBe("ask")
      for (const bad of [{ focused: false }, { password: true }, { enabled: false }, { role: "Document" }]) {
        const evidence = { ...control, ...bad }
        expect(approval(mode, action, evidence, "select", "doc")).toBe("deny")
        expect(() => encodeAction(action, bounds, evidence)).toThrow()
      }
    }
  }
  for (const key of ["Ctrl+C", "Ctrl+V", "Ctrl+X", "Alt+Tab", "Win+D", "Ctrl+Shift+ArrowRight", "Ctrl+A\nfocus"]) {
    const action = { ...request, key }
    expect(() => resolveAction(action, click)).toThrow()
    expect(approval("auto", action, control, "read", "doc")).toBe("deny")
    expect(() => encodeAction(action, bounds, control)).toThrow()
  }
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
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CreateWindowEx(int ex, string cls, string text,
    int style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr module, IntPtr param);
  [DllImport("user32.dll")] static extern IntPtr SetFocus(IntPtr hwnd);
  [DllImport("user32.dll")] static extern IntPtr GetFocus();
  [DllImport("user32.dll", ExactSpelling=true)] static extern IntPtr SendMessageW(IntPtr hwnd, int msg, IntPtr w, IntPtr l);

  sealed class ProbeButton : Button {
    public Action BeginSelection;
    bool dbl;
    protected override CreateParams CreateParams {
      get { var p = base.CreateParams; p.ClassStyle |= 8; return p; }
    }
    protected override void WndProc(ref Message m) {
      switch (m.Msg) {
        case 0x203: dbl = true; Console.WriteLine("double"); return;
        case 0x202:
          if (!dbl) break;
          dbl = false;
          Console.WriteLine("double up");
          return;
        case 0x204: Console.WriteLine("right"); return;
        case 0x205:
          BeginSelection();
          Console.WriteLine("right up");
          return;
      }
      base.WndProc(ref m);
    }
  }

  sealed class SelectionProbe : NativeWindow {
    protected override void WndProc(ref Message m) {
      base.WndProc(ref m);
      if (m.Msg != 0xB1) return;
      int range = SendMessageW(Handle, 0xB0, IntPtr.Zero, IntPtr.Zero).ToInt32();
      Console.WriteLine("range " + (range & 65535) + " " + (range >> 16));
    }
  }
  public static void Run() {
    if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero) throw new InvalidOperationException();
    Application.EnableVisualStyles();
    var form = new Form { Text = "RedSpace CUA test " + System.Diagnostics.Process.GetCurrentProcess().Id,
      ClientSize = new Size(440, 200), AutoScaleMode = AutoScaleMode.None, BackColor = Color.Beige };
    var edit = new TextBox { Left = 15, Top = 20, Width = 300, AccessibleName = "Search", Text = "LxyR" };
    var button = new ProbeButton { Left = 40, Top = 80, Width = 150, Height = 50, Text = "Count" };
    var probe = new SelectionProbe();
    button.BeginSelection = delegate {
      // A real EDIT, separate from the framework's wrapped TextBox. No reads of selected text.
      var h = CreateWindowEx(0, "EDIT", "ABCD", 0x50000000, 15, 150, 300, 25, form.Handle,
        IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
      if (h == IntPtr.Zero) throw new InvalidOperationException();
      SetFocus(h);
      if (GetFocus() != h) throw new InvalidOperationException();
      SendMessageW(h, 0xB1, new IntPtr(1), new IntPtr(2));
      probe.AssignHandle(h);
    };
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
      if (edit.Text == "Notes") Console.WriteLine("set value");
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
      System.Threading.ThreadPool.QueueUserWorkItem(delegate {
        for (int i = 0; i < 3 && Console.ReadLine() == "change"; i++) {
          form.Invoke(new Action(delegate {
            edit.Text = i == 0 ? "Draft" : i == 1 ? "Other" : new string('a', edit.Text.Length);
            Console.WriteLine("changed");
          }));
        }
      });
    };
    Application.Run(form);
  }
}
'@
[RedSpaceInputFixture]::Run()
`

test.if(process.platform === "win32" && process.arch === "x64" && process.env.REDSPACE_CUA_WINDOWS_SMOKE === "1")(
  "native helper checks Unicode edits, focus loss, alternate clicks and native EDIT selection",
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
      wrong[2] = String(Number(wrong[2]) + 1)
      expect(await watch.dispatch(point, wrong.join(","), evidence)).toBe(false)
      wrong[2] = before.bounds.split(",")[2]
      wrong[9] = String(Number(wrong[9]) + 1)
      expect(await watch.dispatch(point, wrong.join(","), evidence)).toBe(false)
      const translated = before.bounds.split(",")
      translated[0] = String(Number(translated[0]) + 20)
      expect(await watch.dispatch(point, translated.join(","), evidence)).toBe(true)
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
      for (const variant of ["double", "right"] as const) {
        const button = await watch.inspect(point)
        expect(button?.role).toBe("Button")
        expect(await watch.dispatch({ ...point, variant }, after.bounds, button)).toBe(true)
        expect((await events.next()).value).toBe(variant)
        expect((await events.next()).value).toBe(variant + " up")
      }
      const edit = await watch.inspect()
      expect(edit).toMatchObject({ role: "Edit", name: "", password: false, focused: true })
      expect(JSON.stringify(edit)).not.toContain("ABCD")
      const select = (key: string) => watch.dispatch({ kind: "key", key }, after.bounds, edit)
      for (const [key, end] of [
        ["Shift+ArrowLeft", 2],
        ["Shift+ArrowRight", 3],
        ["Ctrl+A", 4],
      ] as const) {
        expect(await select(key)).toBe("matched")
        expect((await events.next()).value).toBe("range 0 " + end)
      }
      expect(await select("Shift+ArrowRight")).toBe(false)
      const target = await watch.inspect(point)
      expect(await watch.dispatch({ ...point, variant: "invoke" }, after.bounds, target)).toBe(true)
      expect((await events.next()).value).toBe("clicked 2")
      const recipient = await watch.inspect("replace-begin")
      expect(recipient).toEqual(field)
      const replace = () => watch.dispatch({ kind: "type", text: "Notes", replace: true }, after.bounds, recipient)
      // Background application changes do not alter focus, identity or the window title.
      child.stdin.write("change\n")
      expect((await events.next()).value).toBe("changed")
      expect(await watch.inspect("replace-check")).toBeUndefined()
      const confirm = async () => {
        expect(await watch.inspect("replace-begin")).toEqual(recipient)
        await watch.check()
        expect(await watch.inspect("replace-check")).toEqual(recipient)
      }
      await confirm()
      child.stdin.write("change\n")
      expect((await events.next()).value).toBe("changed")
      expect(await replace()).toBe(false)
      await confirm()
      expect(await replace()).toBe("matched")
      expect(await replace()).toBe(false)
      await confirm()
      expect(await replace()).toBe("already")
      expect((await events.next()).value).toBe("set value")
      const draft = () => watch.dispatch({ kind: "type", text: "x", guardEnter: true }, after.bounds, recipient)
      const enter = () => watch.dispatch({ kind: "key", key: "Enter", guardEnter: true }, after.bounds, recipient)
      expect(await enter()).toBe(false)
      expect(await draft()).toBe("matched")
      child.stdin.write("change\n")
      expect((await events.next()).value).toBe("changed")
      expect(await watch.inspect()).toEqual(recipient)
      expect(await enter()).toBe(false)
      expect(await draft()).toBe("matched")
      await watch.check()
      expect(await watch.inspect()).toEqual(recipient)
      expect(await enter()).toBe(true)
      expect(await enter()).toBe(false)
      // WM_CHAR reached the edit, but the fixture changed focus before the
      // verification pass. It is not safe to report this as never dispatched.
      await rejects(watch.dispatch({ kind: "type", text: "#" }, after.bounds, recipient), /结果未知/)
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
