import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { win32 } from "node:path"
import { MAX_ATTACHMENT_BASE64_BYTES } from "@/session/image-tokens"
import { completeImageMime, imageDimensions } from "@/util/media"
import type { DesktopWindow, Driver, OpenDriver } from "./driver"

const root = process.env.SystemRoot ?? ""

// A blocked PrintWindow must be killable without taking down the desktop. The script never
// receives commands as PowerShell source. The pipe carries one ASCII request/reply at a time.
const source = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies 'System.dll','System.Core.dll','System.Drawing.dll' -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class RedSpaceCapture {
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
  delegate bool Visitor(IntPtr h, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(Visitor visit, IntPtr data);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetShellWindow();
  [DllImport("user32.dll")] static extern IntPtr GetDesktopWindow();
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flag);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int index);
  [DllImport("user32.dll")] static extern bool GetWindowDisplayAffinity(IntPtr h, out uint affinity);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out Rect rect);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder value, int length);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder value, int length);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, uint attribute, out int value, int size);
  [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr obj, int index, StringBuilder value, int size, out int needed);
  [DllImport("wtsapi32.dll")] static extern bool WTSQuerySessionInformation(IntPtr server, int session, int info, out IntPtr ptr, out int size);
  [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr ptr);

  static int self, session;
  static string Encode(string value) { return Convert.ToBase64String(Encoding.UTF8.GetBytes(value)); }

  static bool Unlocked() {
    IntPtr ptr;
    int size;
    if (!WTSQuerySessionInformation(IntPtr.Zero, session, 8, out ptr, out size)) return false;
    try { if (size < 4 || Marshal.ReadInt32(ptr) != 0) return false; }
    finally { WTSFreeMemory(ptr); }
    var desk = OpenInputDesktop(0, false, 1);
    if (desk == IntPtr.Zero) return false;
    try {
      var value = new StringBuilder(256);
      return GetUserObjectInformation(desk, 2, value, value.Capacity * 2, out size)
        && String.Equals(value.ToString(), "Default", StringComparison.OrdinalIgnoreCase);
    } finally { CloseDesktop(desk); }
  }

  sealed class Target {
    public int Width, Height;
    public string Identity, Bounds, Row, App;
  }

  static Target Inspect(IntPtr h) {
    uint pid, affinity;
    uint thread = GetWindowThreadProcessId(h, out pid);
    if (thread == 0 || pid == 0 || pid == self || pid == ${process.pid} || pid == ${process.ppid}
        || h == GetShellWindow() || h == GetDesktopWindow() || GetAncestor(h, 2) != h
        || !IsWindowVisible(h) || IsIconic(h)) return null;
    int hidden;
    // DWM only reports cloaking. Both capture and input use GetWindowRect in physical pixels.
    if (DwmGetWindowAttribute(h, 14, out hidden, 4) != 0 || hidden != 0) return null;
    int ex = GetWindowLong(h, -20);
    if ((ex & (0x80 | 0x08000000)) != 0) return null;
    if (GetWindowDisplayAffinity(h, out affinity) ? affinity != 0 : (ex & 0x80000) != 0) return null;
    var cls = new StringBuilder(256);
    if (GetClassName(h, cls, cls.Capacity) <= 0) return null;
    switch (cls.ToString()) {
      case "Shell_TrayWnd": case "Shell_SecondaryTrayWnd": case "Progman": case "WorkerW":
      case "Windows.UI.Core.CoreWindow": case "#32768": case "tooltips_class32": return null;
    }
    Rect r;
    if (!GetWindowRect(h, out r)) return null;
    int w = checked(r.Right - r.Left), height = checked(r.Bottom - r.Top);
    if (w < 2 || height < 2 || w > 8192 || height > 8192 || (long)w * height > 20000000) return null;
    var title = new StringBuilder(1024);
    int n = GetWindowText(h, title, title.Capacity);
    if (n <= 0 || n >= 1023 || String.IsNullOrWhiteSpace(title.ToString())) return null;
    using (var process = Process.GetProcessById(checked((int)pid))) {
      if (process.SessionId != session || process.HasExited) return null;
      var name = process.ProcessName;
      switch (name.ToLowerInvariant()) {
        case "redspace": case "redspace dev": case "redspace beta": case "redcode":
        case "logonui": case "credentialuibroker": case "consent": case "lockapp":
        case "shellexperiencehost": case "startmenuexperiencehost": case "searchhost": return null;
      }
      var stamp = process.StartTime.ToFileTimeUtc();
      var id = unchecked((uint)h.ToInt64());
      var bounds = String.Join(",", r.Left, r.Top, w, height, pid, thread, Encode(title.ToString()));
      return new Target {
        Width = w, Height = height, Bounds = bounds,
        Identity = String.Join(",", id, pid, thread, stamp, Encode(cls.ToString())),
        Row = String.Join(",", id, bounds, stamp, Encode(cls.ToString())),
        App = String.Join(",", pid, stamp, Encode(name))
      };
    }
  }

  static string ListWindows(uint filter) {
    var rows = new List<string>();
    var seen = new HashSet<uint>();
    EnumWindows(delegate(IntPtr h, IntPtr data) {
      try {
        uint pid;
        if (GetWindowThreadProcessId(h, out pid) == 0 || (filter != 0 && pid != filter) || seen.Contains(pid)) return true;
        var item = Inspect(h);
        if (item != null) {
          if (filter == 0) { seen.Add(pid); rows.Add(item.App); }
          else rows.Add(item.Row);
        }
      } catch (Exception) { /* An inaccessible or exiting process is never a target. */ }
      return rows.Count < 256;
    }, IntPtr.Zero);
    string kind = filter == 0 ? "apps" : "list";
    return rows.Count == 0 ? kind : kind + "|" + String.Join("|", rows);
  }

  static bool Blank(Bitmap image) {
    // A protected or GPU-backed window can return success but paint nothing except the frame.
    var center = image.GetPixel(image.Width / 2, image.Height / 2);
    int varied = 0;
    for (int i = 1; i < 32; i++) for (int j = 1; j < 32; j++) {
      var pixel = image.GetPixel(image.Width * i / 32, image.Height * j / 32);
      if (Math.Abs(pixel.R - center.R) + Math.Abs(pixel.G - center.G) + Math.Abs(pixel.B - center.B) > 12
          && ++varied >= 3) return false;
    }
    return true;
  }

  static string Capture(string identity) {
    var h = new IntPtr(unchecked((int)UInt32.Parse(identity.Split(',')[0])));
    var target = Inspect(h);
    if (target == null || target.Identity != identity) return "gone";
    using (var raw = new Bitmap(target.Width, target.Height, PixelFormat.Format24bppRgb)) {
      using (var canvas = Graphics.FromImage(raw)) {
        canvas.Clear(Color.Black);
        IntPtr dc = canvas.GetHdc();
        try { if (!PrintWindow(h, dc, 2)) return "empty"; }
        finally { canvas.ReleaseHdc(dc); }
      }
      var now = Inspect(h);
      if (now == null || now.Identity != identity || now.Bounds != target.Bounds) return "gone";
      // Limit the uncompressed RGB payload too, so even a noisy PNG fits the attachment budget.
      double scale = Math.Min(1.0, Math.Min(1920.0 / Math.Max(raw.Width, raw.Height),
        Math.Sqrt(1200000.0 / (raw.Width * raw.Height))));
      int w = Math.Max(1, (int)(raw.Width * scale)), height = Math.Max(1, (int)(raw.Height * scale));
      using (var image = new Bitmap(w, height, PixelFormat.Format24bppRgb))
      using (var bytes = new MemoryStream()) {
        using (var g = Graphics.FromImage(image)) {
          g.InterpolationMode = InterpolationMode.HighQualityBilinear;
          g.DrawImage(raw, new Rectangle(0, 0, w, height), 0, 0, raw.Width, raw.Height, GraphicsUnit.Pixel);
        }
        if (Blank(image)) return "empty";
        image.Save(bytes, ImageFormat.Png);
        if (bytes.Length > 3932160) return "empty";
        return String.Join("|", "frame", now.Row, w, height,
          Convert.ToBase64String(bytes.GetBuffer(), 0, checked((int)bytes.Length)));
      }
    }
  }

  public static void Run() {
    System.Threading.Thread.CurrentThread.CurrentCulture = CultureInfo.InvariantCulture;
    using (var process = Process.GetCurrentProcess()) { self = process.Id; session = process.SessionId; }
    if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero) return;
    string request;
    while ((request = Console.ReadLine()) != null) {
      try {
        if (!Unlocked()) { Console.WriteLine("locked"); continue; }
        string reply = request == "ready" ? "ready" : request == "apps" ? ListWindows(0)
          : request.StartsWith("list ", StringComparison.Ordinal) ? ListWindows(UInt32.Parse(request.Substring(5)))
          : request.StartsWith("observe ", StringComparison.Ordinal) ? Capture(request.Substring(8)) : "error";
        Console.WriteLine(Unlocked() ? reply : "locked");
      } catch (Exception) { Console.WriteLine("error"); }
    }
  }
}
'@
[RedSpaceCapture]::Run()
`

const failed = "无法启动 Windows 窗口捕获，请检查 Windows PowerShell 5.1 和设备策略。"
const unavailable = "窗口已关闭、最小化或发生变化，请重新选择或观察。"
const invalid = "窗口捕获进程返回了无效数据。"
const decimal = /^[1-9][0-9]{0,9}$/
function uint(value: string) {
  return decimal.test(value) && Number(value) <= 0xffffffff
}

function decode(value: string, max: number) {
  if (!value || value.length > max * 4) throw new Error(invalid)
  const decoded = Buffer.from(value, "base64").toString("utf8")
  if (decoded.length > max || Buffer.from(decoded).toString("base64") !== value) throw new Error(invalid)
  return decoded
}

function parseApps(line: string) {
  const [kind, ...rows] = line.split("|")
  if (kind !== "apps" || rows.length > 256) throw new Error(invalid)
  return rows.map((row) => {
    const fields = row.split(",")
    const [id, stamp, name] = fields
    if (fields.length !== 3 || !uint(id) || !/^\d{1,19}$/.test(stamp)) throw new Error(invalid)
    return { id, label: decode(name, 255).replace(/[\p{Cc}\p{Cf}]/gu, " ") + " (" + id + ")", stamp }
  })
}

function parseWindow(row: string) {
  const fields = row.split(",")
  const [id, left, top, width, height, pid, thread, title, stamp, cls] = fields
  if (
    fields.length !== 10 ||
    ![id, pid, thread, width, height].every(uint) ||
    ![left, top].every((n) => /^-?\d{1,10}$/.test(n) && Math.abs(Number(n)) <= 0x7fffffff) ||
    !/^\d{1,19}$/.test(stamp) ||
    Number(width) > 8192 ||
    Number(height) > 8192 ||
    Number(width) * Number(height) > 20_000_000
  )
    throw new Error(invalid)
  decode(cls, 255)
  const choice: DesktopWindow = {
    id,
    label: decode(title, 1022).replace(/[\p{Cc}\p{Cf}]/gu, " "),
    bounds: fields.slice(1, 8).join(","),
  }
  return {
    choice,
    pid,
    stamp,
    identity: [id, pid, thread, stamp, cls].join(","),
    width: Number(width),
    height: Number(height),
  }
}

type Target = ReturnType<typeof parseWindow>

function parseList(line: string) {
  const [kind, ...rows] = line.split("|")
  if (kind !== "list" || rows.length > 256) throw new Error(invalid)
  const result = rows.map(parseWindow)
  if (new Set(result.map((item) => item.choice.id)).size !== rows.length) throw new Error(invalid)
  return result
}

function parseFrame(line: string, target: Target) {
  const fields = line.split("|")
  const [kind, row, w, h, data] = fields
  if (kind !== "frame" || fields.length !== 5 || !uint(w) || !uint(h) || data.length > MAX_ATTACHMENT_BASE64_BYTES)
    throw new Error(invalid)
  const current = parseWindow(row)
  if (current.identity !== target.identity) throw new Error(unavailable)
  const width = Number(w)
  const height = Number(h)
  const bytes = Buffer.from(data, "base64")
  const mime = completeImageMime(bytes)
  if (mime !== "image/png") throw new Error(invalid)
  const size = imageDimensions(bytes, mime)
  if (
    !size ||
    size.animated ||
    size.width !== width ||
    size.height !== height ||
    width > Math.min(current.width, 1920) ||
    height > Math.min(current.height, 1920) ||
    width * height > 1_200_000 ||
    bytes.toString("base64") !== data
  )
    throw new Error(invalid)
  return { width, height, mime, data, bounds: current.choice.bounds }
}

/** @internal Spawn is injectable for testing the pipe protocol without a Windows desktop. */
export async function connectNative(
  start: () => ChildProcessWithoutNullStreams,
  disconnected: () => void,
  lifetime: AbortSignal,
  timeout = 12_000,
): Promise<Driver> {
  let child: ChildProcessWithoutNullStreams | undefined
  let pending: PromiseWithResolvers<string> | undefined
  let closed = false
  let ready = false
  let apps: ReturnType<typeof parseApps> = []
  let windows: Target[] = []
  let selected: Target | undefined

  function cancel(error: Error) {
    const active = child
    child = undefined
    pending?.reject(error)
    pending = undefined
    active?.stdin.destroy()
    active?.kill()
  }
  function close() {
    closed = true
    lifetime.removeEventListener("abort", close)
    cancel(new Error("窗口捕获已关闭。"))
    apps = []
    windows = []
    selected = undefined
  }
  function lost(error: Error) {
    if (closed) return
    cancel(error)
    close()
    if (ready) disconnected()
  }

  function launch() {
    const process = start()
    const fail = () => {
      if (process === child) lost(new Error(failed))
    }
    process.on("error", fail)
    process.on("exit", fail)
    process.stdin.on("error", fail)
    process.stdout.on("error", fail)
    process.stderr.on("error", fail)
    process.stderr.resume()
    const chunks: Buffer[] = []
    let length = 0
    process.stdout.on("data", (chunk: Buffer) => {
      if (process !== child) return
      length += chunk.length
      const eol = chunk.indexOf(10)
      if (!pending || length > MAX_ATTACHMENT_BASE64_BYTES + 8192 || (eol !== -1 && eol !== chunk.length - 1))
        return lost(new Error(invalid))
      chunks.push(chunk)
      if (eol === -1) return
      const line = Buffer.concat(chunks)
        .toString("latin1")
        .replace(/\r?\n$/, "")
      chunks.length = 0
      length = 0
      pending.resolve(line)
    })
    return process
  }

  async function request(command: string, signal: AbortSignal) {
    signal.throwIfAborted()
    if (closed) throw new Error("窗口捕获已关闭。")
    if (pending) throw new Error("窗口捕获正在进行。")
    child ??= launch()
    const reply = Promise.withResolvers<string>()
    pending = reply
    // Pause interrupts even a hung PrintWindow. Only a subsequent explicit observation can
    // start a new helper. Its first request still carries the original window identity.
    const abort = () => cancel(new Error("已取消窗口捕获。"))
    const timer = setTimeout(() => lost(new Error("窗口捕获超时。")), timeout)
    signal.addEventListener("abort", abort, { once: true })
    try {
      child.stdin.write(command + "\n")
      const line = await reply.promise
      signal.throwIfAborted()
      if (closed) throw new Error("窗口捕获已关闭。")
      if (line === "locked") throw new Error("请先解锁 Windows 并返回交互桌面。")
      if (line === "gone") throw new Error(unavailable)
      if (line === "empty") throw new Error("此窗口无法返回有效画面，可能受保护或不支持后台截图。")
      if (line === "error") throw new Error("Windows 无法读取目标窗口。")
      return line
    } finally {
      signal.removeEventListener("abort", abort)
      clearTimeout(timer)
      if (pending === reply) pending = undefined
    }
  }

  lifetime.throwIfAborted()
  lifetime.addEventListener("abort", close, { once: true })
  try {
    if ((await request("ready", lifetime)) !== "ready") throw new Error(failed)
    ready = true
  } catch (error) {
    close()
    throw error
  }

  return {
    async apps(signal) {
      if (selected) throw new Error(unavailable)
      apps = parseApps(await request("apps", signal))
      windows = []
      return apps.map(({ id, label }) => ({ id, label }))
    },
    async windows(appID, signal) {
      const app = apps.find((item) => item.id === appID)
      if (!app || selected) throw new Error(unavailable)
      windows = parseList(await request("list " + app.id, signal)).filter(
        (item) => item.pid === appID && item.stamp === app.stamp,
      )
      return windows.map((item) => item.choice)
    },
    async observe(windowID, signal) {
      const target = selected ?? windows.find((item) => item.choice.id === windowID)
      if (!target || target.choice.id !== windowID) throw new Error(unavailable)
      selected = target
      apps = []
      windows = []
      return parseFrame(await request("observe " + target.identity, signal), target)
    },
    async close() {
      close()
    },
  }
}

export const openDriver: OpenDriver = async (disconnected, signal) => {
  if (process.platform !== "win32" || process.arch !== "x64" || !/^[a-z]:[\\/]/i.test(root)) throw new Error(failed)
  const cwd = win32.join(root, "System32")
  const exe = win32.join(cwd, "WindowsPowerShell", "v1.0", "powershell.exe")
  return connectNative(
    () =>
      spawn(exe, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Mta", "-Command", source], {
        cwd,
        windowsHide: true,
        stdio: "pipe",
      }),
    disconnected,
    signal,
  )
}
