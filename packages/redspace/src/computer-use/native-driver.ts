import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { win32 } from "node:path"
import { validComputerRegion, type ComputerRegion } from "@redcode-ai/core/computer-use"
import { MAX_ATTACHMENT_BASE64_BYTES } from "@/session/image-tokens"
import { completeImageMime, imageDimensions } from "@/util/media"
import type { DesktopWindow, Driver, OpenDriver } from "./driver"
import { parseTree, treeBytes, treeSource } from "./native-tree"

const root = process.env.SystemRoot ?? ""

// A blocked PrintWindow must be killable without taking down the desktop. The script never
// receives commands as PowerShell source. The pipe carries one ASCII request/reply at a time.
const source = String.raw`
$ErrorActionPreference = 'Stop'
$refs = @('System.dll','System.Core.dll','System.Drawing.dll')
$code = @'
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
#if UIA
using System.Windows.Automation;
#endif

public static class RedSpaceCapture {
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] struct Point { public int X, Y; }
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
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out Rect rect);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref Point point);
  [DllImport("dwmapi.dll")] static extern int DwmFlush();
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
    public int Left, Top, Width, Height;
    public uint Pid;
    public string Identity, Bounds, Row, App;
  }

  static Target Inspect(IntPtr h, bool capture = false) {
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
    if (GetWindowDisplayAffinity(h, out affinity) ? affinity != 0 : (ex & 0x80000) != 0) {
      if (capture) throw new UnauthorizedAccessException();
      return null;
    }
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
        Left = r.Left, Top = r.Top, Width = w, Height = height, Bounds = bounds, Pid = pid,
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

  static bool Blank(Bitmap image, Rectangle client) {
    // Title bars and resize borders alone do not establish a successful capture.
    // A compositor can also paint the toolbar but return a black client underneath.
    var center = image.GetPixel(client.X + client.Width / 2, client.Y + client.Height / 2);
    int varied = 0, lit = 0;
    for (int y = 1; y < 48; y++) for (int x = 1; x < 48; x++) {
      var pixel = image.GetPixel(client.X + client.Width * x / 48, client.Y + client.Height * y / 48);
      if (Math.Abs(pixel.R - center.R) + Math.Abs(pixel.G - center.G) + Math.Abs(pixel.B - center.B) > 12)
        varied++;
      if (x >= 8 && x < 40 && y >= 12 && y < 40 && (pixel.R > 3 || pixel.G > 3 || pixel.B > 3))
        lit++;
      if (varied >= 3 && lit >= 3) return false;
    }
    return true;
  }

  static Rectangle Area(Target target, string region) {
    if (region == null) return new Rectangle(0, 0, target.Width, target.Height);
    var f = region.Split(',');
    if (f.Length != 4) throw new FormatException();
    int x = Int32.Parse(f[0], NumberStyles.None), y = Int32.Parse(f[1], NumberStyles.None);
    int w = Int32.Parse(f[2], NumberStyles.None), h = Int32.Parse(f[3], NumberStyles.None);
    if (x >= 1000 || y >= 1000 || w < 1 || h < 1 || w > 1000 - x || h > 1000 - y)
      throw new FormatException();
    // Round outwards so a positive sub-pixel selection includes at least one source pixel.
    return Rectangle.FromLTRB(x * target.Width / 1000, y * target.Height / 1000,
      ((x + w) * target.Width + 999) / 1000, ((y + h) * target.Height + 999) / 1000);
  }

  static void Draw(Bitmap source, Bitmap output) {
    using (var g = Graphics.FromImage(output))
    using (var attr = new ImageAttributes()) {
      attr.SetWrapMode(WrapMode.TileFlipXY);
      g.InterpolationMode = InterpolationMode.HighQualityBilinear;
      g.PixelOffsetMode = PixelOffsetMode.Half;
      g.DrawImage(source, new Rectangle(0, 0, output.Width, output.Height),
        0, 0, source.Width, source.Height, GraphicsUnit.Pixel, attr);
    }
  }

  static string Fingerprint(Bitmap image) {
    // Average the delivered pixels into a small row-major RGB grid for in-memory comparisons.
    using (var sample = new Bitmap(32, 32, PixelFormat.Format24bppRgb)) {
      Draw(image, sample);
      var rgb = new byte[32 * 32 * 3];
      int i = 0;
      for (int y = 0; y < 32; y++) for (int x = 0; x < 32; x++) {
        var pixel = sample.GetPixel(x, y);
        rgb[i++] = pixel.R;
        rgb[i++] = pixel.G;
        rgb[i++] = pixel.B;
      }
      return Convert.ToBase64String(rgb);
    }
  }

  static string Frame(Bitmap raw, Rectangle area, Target target) {
    // Crop the physical window before scaling. Isolate pixels at the crop edges so even the
    // bilinear filter's sampling footprint cannot include neighbours outside the selection.
    double scale = Math.Min(1.0, Math.Min(1920.0 / Math.Max(area.Width, area.Height),
      Math.Sqrt(1200000.0 / (area.Width * area.Height))));
    int w = Math.Max(1, (int)(area.Width * scale)), h = Math.Max(1, (int)(area.Height * scale));
    using (var image = new Bitmap(w, h, PixelFormat.Format24bppRgb))
    using (var bytes = new MemoryStream()) {
      if (area.Size == raw.Size) Draw(raw, image);
      else using (var crop = raw.Clone(area, raw.PixelFormat)) Draw(crop, image);
      image.Save(bytes, ImageFormat.Png);
      if (bytes.Length > 3932160) return "error";
      return String.Join("|", "frame", target.Row, String.Join(",", area.X, area.Y, area.Width, area.Height),
        w, h, Fingerprint(image), Convert.ToBase64String(bytes.GetBuffer(), 0, checked((int)bytes.Length)));
    }
  }

  static bool SameTarget(IntPtr h, Target target) {
    var now = Inspect(h, true);
    return now != null && now.Identity == target.Identity && now.Bounds == target.Bounds;
  }

#if UIA
  ${treeSource}
#else
  static string Controls(string identity) { return "none"; }
#endif

  static string Capture(string request) {
    var fields = request.Split(' ');
    if (fields.Length > 2) return "error";
    var identity = fields[0];
    var h = new IntPtr(unchecked((int)UInt32.Parse(identity.Split(',')[0])));
    var target = Inspect(h, true);
    if (target == null || target.Identity != identity) return "gone";
    var area = Area(target, fields.Length == 2 ? fields[1] : null);
    Rect client;
    var origin = new Point();
    if (!GetClientRect(h, out client) || !ClientToScreen(h, ref origin)) return "unsupported";
    var body = Rectangle.Intersect(new Rectangle(0, 0, target.Width, target.Height),
      new Rectangle(origin.X - target.Left, origin.Y - target.Top, client.Right, client.Bottom));
    if (body.Width < 2 || body.Height < 2) return "unsupported";

    const uint PW_RENDERFULLCONTENT = 2;
    using (var raw = new Bitmap(target.Width, target.Height, PixelFormat.Format32bppRgb)) {
      for (int attempt = 0; attempt < 2; attempt++) {
        if (attempt != 0) {
          // A freshly composed GPU surface may be transiently blank. Wait one DWM present
          // and retry only the same window API, with the same authorization checks.
          if (DwmFlush() != 0) return "empty";
          if (!Unlocked()) return "locked";
          if (!SameTarget(h, target)) return "gone";
        }
        using (var canvas = Graphics.FromImage(raw)) {
          canvas.Clear(Color.Black);
          IntPtr dc = canvas.GetHdc();
          try { if (!PrintWindow(h, dc, PW_RENDERFULLCONTENT)) return "unsupported"; }
          finally { canvas.ReleaseHdc(dc); }
        }
        if (!SameTarget(h, target)) return "gone";
        if (!Blank(raw, body)) return Frame(raw, area, target);
      }
      return "empty";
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
          : request.StartsWith("controls ", StringComparison.Ordinal) ? Controls(request.Substring(9))
          : request.StartsWith("observe ", StringComparison.Ordinal) ? Capture(request.Substring(8)) : "error";
        Console.WriteLine(Unlocked() ? reply : "locked");
      } catch (UnauthorizedAccessException) { Console.WriteLine("blocked"); }
        catch (Exception) { Console.WriteLine("error"); }
    }
  }
}
'@
try {
  Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
  $uia = @([System.Windows.Automation.AutomationElement].Assembly.Location,
           [System.Windows.Automation.ControlType].Assembly.Location,
           [System.Windows.Rect].Assembly.Location)
  Add-Type -ReferencedAssemblies ($refs + $uia) -TypeDefinition ("#define UIA" + [Environment]::NewLine + $code)
} catch {
  Add-Type -ReferencedAssemblies $refs -TypeDefinition $code
}
[RedSpaceCapture]::Run()
`

const failed = "无法启动 Windows 窗口捕获，请检查 Windows PowerShell 5.1 和设备策略。"
const unavailable = "窗口已关闭、最小化或发生变化，请重新选择或观察。"
const invalid = "窗口捕获进程返回了无效数据。"
const fingerprintLength = 4096 // 32 × 32 RGB samples, Base64 without padding

export class UnsupportedCapture extends Error {
  constructor() {
    super("此窗口受保护、不支持后台截图或只返回空白画面，请手动核对。")
  }
}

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

function parseFrame(line: string, target: Target, region?: ComputerRegion, tree?: string) {
  const fields = line.split("|")
  const [kind, row, area, w, h, fingerprint, data] = fields
  if (
    kind !== "frame" ||
    fields.length !== 7 ||
    !uint(w) ||
    !uint(h) ||
    fingerprint.length !== fingerprintLength ||
    /[^A-Za-z0-9+/]/.test(fingerprint) ||
    data.length > MAX_ATTACHMENT_BASE64_BYTES
  )
    throw new Error(invalid)
  const current = parseWindow(row)
  if (current.identity !== target.identity) throw new Error(unavailable)
  // Check the source rectangle too. A shifted crop or a scaled full frame can have
  // the same dimensions as the requested region.
  const x = region ? Math.floor((region.x * current.width) / 1000) : 0
  const y = region ? Math.floor((region.y * current.height) / 1000) : 0
  const sw = region ? Math.ceil(((region.x + region.width) * current.width) / 1000) - x : current.width
  const sh = region ? Math.ceil(((region.y + region.height) * current.height) / 1000) - y : current.height
  if (area !== [x, y, sw, sh].join(",")) throw new Error(invalid)
  const scale = Math.min(1, 1920 / Math.max(sw, sh), Math.sqrt(1_200_000 / (sw * sh)))
  const width = Number(w)
  const height = Number(h)
  if (width !== Math.max(1, Math.floor(sw * scale)) || height !== Math.max(1, Math.floor(sh * scale)))
    throw new Error(invalid)
  const bytes = Buffer.from(data, "base64")
  const mime = completeImageMime(bytes)
  if (mime !== "image/png") throw new Error(invalid)
  const size = imageDimensions(bytes, mime)
  if (!size || size.animated || size.width !== width || size.height !== height || bytes.toString("base64") !== data)
    throw new Error(invalid)
  const controls = tree && !region ? parseTree(tree, row) : undefined
  return { width, height, mime, data, fingerprint, bounds: current.choice.bounds, ...(controls && { controls }) }
}

/** @internal Spawn is injectable for testing the pipe protocol without a Windows desktop. */
export async function connectNative(
  start: () => ChildProcessWithoutNullStreams,
  disconnected: () => void,
  lifetime: AbortSignal,
  timeout = 12_000,
): Promise<Driver> {
  let child: ChildProcessWithoutNullStreams | undefined
  let pending: (PromiseWithResolvers<string> & { limit: number }) | undefined
  let closed = false
  let ready = false
  let apps: ReturnType<typeof parseApps> = []
  let windows: Target[] = []
  let selected: Target | undefined

  function resetHelper(error?: Error) {
    const active = child
    child = undefined
    if (error) pending?.reject(error)
    else pending?.resolve("none")
    pending = undefined
    active?.stdin.destroy()
    active?.kill()
  }
  function close() {
    closed = true
    lifetime.removeEventListener("abort", close)
    resetHelper(new Error("窗口捕获已关闭。"))
    apps = []
    windows = []
    selected = undefined
  }
  function lost(error: Error) {
    if (closed) return
    resetHelper(error)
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
      if (!pending || length > pending.limit || (eol !== -1 && eol !== chunk.length - 1))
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
    const tree = command.startsWith("controls ")
    const reply = {
      ...Promise.withResolvers<string>(),
      limit: tree ? treeBytes : MAX_ATTACHMENT_BASE64_BYTES + fingerprintLength + 8192,
    }
    pending = reply
    // Pause interrupts even a hung PrintWindow. Only a subsequent explicit observation can
    // start a new helper. Its first request still carries the original window identity.
    const abort = () => resetHelper(new Error("已取消窗口捕获。"))
    const timer = setTimeout(
      () => {
        // UIA may block inside a third-party provider. Tear down that helper and take the
        // still-pending screenshot on a fresh one, which rechecks the target and desktop.
        if (!tree) return lost(new Error("窗口捕获超时。"))
        resetHelper()
      },
      tree ? Math.min(timeout, 2500) : timeout,
    )
    signal.addEventListener("abort", abort, { once: true })
    try {
      child.stdin.write(command + "\n")
      const line = await reply.promise
      signal.throwIfAborted()
      if (closed) throw new Error("窗口捕获已关闭。")
      if (line === "locked") throw new Error("请先解锁 Windows 并返回交互桌面。")
      if (line === "gone") throw new Error(unavailable)
      if (tree && ["empty", "unsupported", "error"].includes(line)) return "none"
      if (line === "empty" || line === "unsupported" || line === "blocked") throw new UnsupportedCapture()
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
    async observe(windowID, signal, region, controls) {
      const target = selected ?? windows.find((item) => item.choice.id === windowID)
      if (!target || target.choice.id !== windowID) throw new Error(unavailable)
      const crop = region === undefined ? undefined : { ...region }
      if (crop !== undefined && !validComputerRegion(crop)) throw new Error("截图区域超出窗口范围。")
      const suffix = crop ? " " + [crop.x, crop.y, crop.width, crop.height].join(",") : ""
      selected = target
      apps = []
      windows = []
      const tree = !crop && controls === true ? await request("controls " + target.identity, signal) : undefined
      return parseFrame(await request("observe " + target.identity + suffix, signal), target, crop, tree)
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
