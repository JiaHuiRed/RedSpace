import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { win32 } from "node:path"
import { createInterface } from "node:readline"

export type WindowWatch = (() => void) & { check: () => Promise<void> }

// Fixed script. The only inputs are a decimal HWND and blank request lines on stdin.
// No key values, pointer positions or timestamps cross the process boundary.
const source = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class RedSpaceWindowWatch {
  [StructLayout(LayoutKind.Sequential)] struct Point { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] struct LastInput { public uint Size, Tick; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput input);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool GetCursorPos(out Point point);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flag);

  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, System.Text.StringBuilder text, int size);

  static bool ProtectedWindow(IntPtr hwnd, uint pid) {
    if (pid == ${process.ppid} || pid == ${process.pid}) return true;
    var name = new System.Text.StringBuilder(256);
    if (GetClassName(hwnd, name, name.Capacity) == 0) return true;
    switch (name.ToString()) {
      case "Shell_TrayWnd": case "Shell_SecondaryTrayWnd": case "Progman": case "WorkerW": return true;
      default: return false;
    }
  }

  static bool Target(IntPtr hwnd, IntPtr target) {
    return hwnd == target || GetAncestor(hwnd, 2) == target || GetAncestor(hwnd, 3) == target;
  }

  public static void Run() {
    var target = new IntPtr(Int64.Parse(Console.ReadLine()));
    uint owner;
    var thread = GetWindowThreadProcessId(target, out owner);
    var input = new LastInput { Size = (uint)Marshal.SizeOf(typeof(LastInput)) };
    bool first = true;
    while (Console.ReadLine() != null) {
      uint pid;
      if (thread == 0 || owner == 0 || ProtectedWindow(target, owner) || !IsWindow(target) || !IsWindowVisible(target) || IsIconic(target)
          || GetWindowThreadProcessId(target, out pid) != thread || pid != owner) {
        Console.WriteLine("gone");
        return;
      }
      var before = input.Tick;
      Point cursor;
      if (!GetLastInputInfo(ref input) || !GetCursorPos(out cursor)) {
        Console.WriteLine("failed");
        return;
      }
      // The gesture that enabled the watcher is the baseline, not an intervention.
      if (!first && input.Tick != before) {
        var foreground = GetForegroundWindow();
        var under = WindowFromPoint(cursor);
        if (foreground == IntPtr.Zero || under == IntPtr.Zero) {
          Console.WriteLine("failed");
          return;
        }
        if (Target(foreground, target) || Target(under, target)) {
          Console.WriteLine("busy");
          return;
        }
      }
      first = false;
      Console.WriteLine("ok");
      Console.Out.Flush();
    }
  }
}
'@
[RedSpaceWindowWatch]::Run()
`

const root = process.env.SystemRoot ?? "C:\\Windows"
const failed = "窗口监视失效，已暂停电脑操作"

export async function watchWindow(
  windowID: string,
  pause: (reason: string) => void,
  signal: AbortSignal,
): Promise<WindowWatch> {
  signal.throwIfAborted()
  if (!/^[1-9][0-9]{0,9}$/.test(windowID) || Number(windowID) > 0xffffffff) throw new Error("无效的窗口 ID")
  if (process.platform !== "win32") throw new Error("窗口监视仅支持 Windows")
  if (!/^[A-Za-z]:[\\/]/.test(root)) throw new Error(failed)
  const cwd = win32.join(root, "System32")
  const exe = win32.join(cwd, "WindowsPowerShell", "v1.0", "powershell.exe")
  const child = spawn(exe, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", source], {
    cwd,
    windowsHide: true,
    stdio: "pipe",
  })
  return monitorWindow(child, windowID, pause, signal)
}

/** @internal One outstanding sample at a time. An explicit check always requests a fresh sample. */
export async function monitorWindow(
  child: ChildProcessWithoutNullStreams,
  windowID: string,
  pause: (reason: string) => void,
  signal: AbortSignal,
  timeout = 1500,
): Promise<WindowWatch> {
  const lines = createInterface({ input: child.stdout })
  let ready = false
  let stopped: Error | undefined
  let pending: PromiseWithResolvers<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  function stop(message: string, notify: boolean) {
    if (stopped) return
    stopped = new Error(message)
    clearTimeout(timer)
    signal.removeEventListener("abort", close)
    pending?.reject(stopped)
    pending = undefined
    lines.close()
    child.stdin.destroy()
    child.kill()
    if (notify && ready) pause(message)
  }

  function close() {
    stop("窗口监视已关闭", false)
  }

  function lost() {
    stop(failed, true)
  }

  async function check() {
    while (pending) await pending.promise
    if (stopped) throw stopped
    clearTimeout(timer)
    const request = Promise.withResolvers<void>()
    pending = request
    timer = setTimeout(lost, ready ? timeout : 12000)
    child.stdin.write(ready ? "\n" : windowID + "\n\n")
    await request.promise
    if (stopped) throw stopped
  }

  lines.on("line", (line) => {
    if (!pending) return lost()
    if (line === "busy") return stop("检测到用户正在操作目标窗口，已暂停电脑操作", true)
    if (line === "gone") return stop("目标窗口已关闭、隐藏或发生变化，已暂停电脑操作", true)
    if (line !== "ok") return lost()
    clearTimeout(timer)
    ready = true
    pending.resolve()
    pending = undefined
    timer = setTimeout(() => void check().catch(lost), 100)
  })
  lines.on("close", lost)
  lines.on("error", lost)
  child.on("error", lost)
  child.on("exit", lost)
  child.stdin.on("error", lost)
  child.stdout.on("error", lost)
  child.stderr.on("error", lost)
  child.stderr.resume()
  signal.addEventListener("abort", close, { once: true })
  if (signal.aborted) close()
  await check()
  return Object.assign(close, { check })
}
