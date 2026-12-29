import { guardSource } from "./native-guard"
import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { nativeHost, nativePipe, wireSource, cleanupFailed } from "./native-wire"
import { validComputerRegion, type ComputerRegion } from "@redcode-ai/core/computer-use"
import { MAX_ATTACHMENT_BASE64_BYTES } from "@/session/image-tokens"
import { completeImageMime, imageDimensions } from "@/util/media"
import type { DesktopWindow, Driver, Frame, OpenDriver, Probe } from "./driver"
import { graphicsCaptureSource } from "./native-capture"
import { outlineSource } from "./native-outline"
import { ceiling, localPolicy } from "./policy"
import { parseTree, treeBytes, treeSource } from "./native-tree"

// A blocked PrintWindow must be killable without taking down the desktop. The script never
// receives commands as PowerShell source. The pipe carries one ASCII request/reply at a time.
export const captureScript = String.raw`
$ErrorActionPreference = 'Stop'
$refs = @('System.dll','System.Core.dll','System.Drawing.dll','System.Windows.Forms.dll')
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
  ${wireSource}
  ${guardSource}
  ${graphicsCaptureSource}
  ${outlineSource}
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
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out Rect rect);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref Point point);
  [DllImport("dwmapi.dll")] static extern int DwmFlush();
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out Rect rect);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder value, int length);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder value, int length);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, uint attribute, out int value, int size);
  static int self, session;
  static string Encode(string value) { return Convert.ToBase64String(Encoding.UTF8.GetBytes(value)); }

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
      var dpi = GetDpiForWindow(h);
      if (dpi < 48 || dpi > 960) return null;
      var bounds = String.Join(",", r.Left, r.Top, w, height, pid, thread, Encode(title.ToString()), stamp, Encode(cls.ToString()), dpi);
      return new Target {
        Left = r.Left, Top = r.Top, Width = w, Height = height, Bounds = bounds, Pid = pid,
        Identity = String.Join(",", id, pid, thread, stamp, Encode(cls.ToString())),
        Row = String.Join(",", id, bounds),
        App = String.Join(",", pid, stamp, Encode(name))
      };
    }
  }

  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
  static extern int GetApplicationUserModelId(IntPtr process, ref uint length, StringBuilder name);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder path, ref uint size);
  static string PolicyIdentity(uint pid) {
    var handle = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
    if (handle == IntPtr.Zero) throw new UnauthorizedAccessException();
    try {
      var file = new StringBuilder(1025);
      uint length = (uint)file.Capacity;
      if (!QueryFullProcessImageName(handle, 0, file, ref length)) throw new InvalidOperationException();
      var app = new StringBuilder(257);
      uint size = (uint)app.Capacity;
      int result = GetApplicationUserModelId(handle, ref size, app);
      // APPMODEL_ERROR_NO_APPLICATION: ordinary, unpackaged desktop executable.
      if (result != 0 && result != 15703) throw new InvalidOperationException();
      return "," + Encode(file.ToString()) + "," + (result == 0 ? Encode(app.ToString()) : "");
    } finally { CloseHandle(handle); }
  }

  static string ListWindows(uint filter, bool policy = false) {
    var rows = new List<string>();
    var seen = new HashSet<uint>();
    EnumWindows(delegate(IntPtr h, IntPtr data) {
      try {
        uint pid;
        if (GetWindowThreadProcessId(h, out pid) == 0 || (filter != 0 && pid != filter) || seen.Contains(pid)) return true;
        var item = Inspect(h);
        if (item != null) {
          if (filter == 0) { seen.Add(pid); rows.Add(item.App + (policy ? PolicyIdentity(pid) : "")); }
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

  static string Frame(Bitmap raw, Rectangle area, Target target, bool preview, bool probe) {
    // Crop the physical window before scaling. Isolate pixels at the crop edges so even the
    // bilinear filter's sampling footprint cannot include neighbours outside the selection.
    double scale = Math.Min(1.0, Math.Min((preview ? 640.0 : 1920.0) / Math.Max(area.Width, area.Height),
      Math.Sqrt((preview ? 200000.0 : 1200000.0) / (area.Width * area.Height))));
    int w = Math.Max(1, (int)(area.Width * scale)), h = Math.Max(1, (int)(area.Height * scale));
    using (var image = new Bitmap(w, h, PixelFormat.Format24bppRgb))
    using (var bytes = new MemoryStream()) {
      if (area.Size == raw.Size) Draw(raw, image);
      else using (var crop = raw.Clone(area, raw.PixelFormat)) Draw(crop, image);
      string source = graphics == null ? "print" : "wgc";
      string rect = String.Join(",", area.X, area.Y, area.Width, area.Height);
      if (probe) return String.Join("|", "probe", target.Row, rect, w, h, Fingerprint(image), "", source);
      image.Save(bytes, ImageFormat.Png);
      if (bytes.Length > 3932160) return "error";
      return String.Join("|", "frame", target.Row, rect, w, h, Fingerprint(image),
        Convert.ToBase64String(bytes.GetBuffer(), 0, checked((int)bytes.Length)), source);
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

  static string Capture(string request, bool preview = false, bool probe = false) {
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

    using (var raw = new Bitmap(target.Width, target.Height, PixelFormat.Format32bppRgb)) {
      for (int attempt = 0; attempt < 2; attempt++) {
        if (attempt != 0) {
          // A freshly composed GPU surface may be transiently blank. Wait one DWM present
          // and retry only the same window API, with the same authorization checks.
          if (DwmFlush() != 0) return "empty";
          if (!Unlocked()) return "locked";
          if (!SameTarget(h, target)) return "gone";
        }
        if (!CaptureWindow(h, target, raw)) return "unsupported";
        if (!Unlocked()) return "locked";
        if (!SameTarget(h, target)) return "gone";
        if (!Blank(raw, body)) return Frame(raw, area, target, preview, probe);
      }
      return "empty";
    }
  }

  public static void Run() {
    System.Threading.Thread.CurrentThread.CurrentCulture = CultureInfo.InvariantCulture;
    using (var process = Process.GetCurrentProcess()) { self = process.Id; session = process.SessionId; }
    if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero) return;
    if (!Wire.Hello("capture")) return;
    string request;
    while ((request = Wire.ReadCommand(false)) != null) {
      try {
        if (!Unlocked()) { Wire.Reply("locked"); continue; }
        string reply = request == "ready" ? "ready" : request == "apps" ? ListWindows(0)
          : request == "apps policy" ? ListWindows(0, true)
          : request.StartsWith("list ", StringComparison.Ordinal) ? ListWindows(UInt32.Parse(request.Substring(5)))
          : request.StartsWith("select ", StringComparison.Ordinal) ? Outline.Mark(request.Substring(7))
          : request.StartsWith("guide ", StringComparison.Ordinal) ? Outline.Guide(request.Substring(6))
          : request.StartsWith("controls ", StringComparison.Ordinal) ? Controls(request.Substring(9))
          : request.StartsWith("preview ", StringComparison.Ordinal) ? Capture(request.Substring(8), true)
          : request.StartsWith("probe ", StringComparison.Ordinal) ? Capture(request.Substring(6), false, true)
          : request.StartsWith("observe ", StringComparison.Ordinal) ? Capture(request.Substring(8)) : "error";
        Wire.Reply(Unlocked() ? reply : "locked");
      } catch (UnauthorizedAccessException) { Wire.Reply("blocked"); }
        catch (Exception) { Wire.Reply("error"); }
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

function parseApps(line: string, scoped: boolean) {
  const [kind, ...rows] = line.split("|")
  if (kind !== "apps" || rows.length > 256) throw new Error(invalid)
  const seen = new Set<string>()
  return rows.map((row) => {
    const fields = row.split(",")
    const [id, stamp, name, exe, aumid] = fields
    if (fields.length !== (scoped ? 5 : 3) || !uint(id) || seen.has(id) || !/^\d{1,19}$/.test(stamp))
      throw new Error(invalid)
    seen.add(id)
    return {
      id,
      label: decode(name, 255).replace(/[\p{Cc}\p{Cf}]/gu, " ") + " (" + id + ")",
      stamp,
      identity: scoped ? { exe: decode(exe, 1024), aumid: aumid ? decode(aumid, 256) : "" } : undefined,
    }
  })
}

function parseWindow(row: string) {
  const fields = row.split(",")
  const [id, left, top, width, height, pid, thread, title, stamp, cls, dpi] = fields
  if (
    fields.length !== 11 ||
    !uint(dpi) ||
    Number(dpi) < 48 ||
    Number(dpi) > 960 ||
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
    bounds: fields.slice(1).join(","),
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

function parseCapture(line: string, target: Target, probe: true): Probe
function parseCapture(
  line: string,
  target: Target,
  probe: false,
  region?: ComputerRegion,
  tree?: string,
  preview?: boolean,
): Frame
function parseCapture(
  line: string,
  target: Target,
  probe: boolean,
  region?: ComputerRegion,
  tree?: string,
  preview = false,
): Frame | Probe {
  const fields = line.split("|")
  const [kind, row, area, w, h, fingerprint, data, source] = fields
  if (
    kind !== (probe ? "probe" : "frame") ||
    (probe && data !== "") ||
    fields.length !== 8 ||
    (source !== "print" && source !== "wgc") ||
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
  const scale = Math.min(
    1,
    (preview ? 640 : 1920) / Math.max(sw, sh),
    Math.sqrt((preview ? 200_000 : 1_200_000) / (sw * sh)),
  )
  const width = Number(w)
  const height = Number(h)
  if (width !== Math.max(1, Math.floor(sw * scale)) || height !== Math.max(1, Math.floor(sh * scale)))
    throw new Error(invalid)
  if (probe) return { width, height, bounds: current.choice.bounds, fingerprint, capture: source }
  const bytes = Buffer.from(data, "base64")
  const mime = completeImageMime(bytes)
  if (mime !== "image/png") throw new Error(invalid)
  const size = imageDimensions(bytes, mime)
  if (!size || size.animated || size.width !== width || size.height !== height || bytes.toString("base64") !== data)
    throw new Error(invalid)
  const more = tree?.endsWith("|+")
  const controls = tree && !region ? parseTree(more ? tree.slice(0, -2) : tree, row) : undefined
  return {
    width,
    height,
    mime,
    data,
    fingerprint,
    capture: source,
    bounds: current.choice.bounds,
    ...(controls && { controls }),
    ...(controls && more && { moreControls: true }),
  }
}

/** @internal Spawn is injectable for testing the pipe protocol without a Windows desktop. */
export async function connectNative(
  start: () => ChildProcessWithoutNullStreams,
  disconnected: () => void,
  lifetime: AbortSignal,
  timeout = 12_000,
  policy?: ReturnType<typeof localPolicy>,
): Promise<Driver> {
  let pipe: ReturnType<typeof nativePipe> | undefined
  let busy = false
  let closed = false
  let ready = false
  let apps: (ReturnType<typeof parseApps>[number] & { cap?: DesktopWindow["cap"] })[] = []
  let windows: Target[] = []
  let selected: Target | undefined
  let marked = false

  function close() {
    closed = true
    lifetime.removeEventListener("abort", close)
    pipe?.cancel(new Error("窗口捕获已关闭。"))
    pipe = undefined
    apps = []
    windows = []
    selected = undefined
  }
  function lost() {
    if (closed) return
    close()
    if (ready) disconnected()
  }

  async function request(command: string, signal: AbortSignal) {
    signal.throwIfAborted()
    if (closed) throw new Error("窗口捕获已关闭。")
    if (busy) throw new Error("窗口捕获正在进行。")
    const first = !pipe
    const active = (pipe ??= nativePipe(start(), "capture", lost, failed))
    const tree = command.startsWith("controls ")
    const abort = () => {
      if (pipe === active) pipe = undefined
      active.cancel(new Error("已取消窗口捕获。"))
    }
    signal.addEventListener("abort", abort, { once: true })
    busy = true
    let line: string
    try {
      if (first) {
        await active.request(undefined, timeout)
        signal.throwIfAborted()
        if (marked && selected && (await active.request("select " + selected.identity, timeout)) !== "selected")
          throw new Error(unavailable)
      }
      signal.throwIfAborted()
      if (closed) throw new Error("窗口捕获已关闭。")
      line = await active.request(
        command,
        tree ? Math.min(timeout, 2500) : timeout,
        tree
          ? treeBytes + 64
          : (command.startsWith("probe ") ? 0 : MAX_ATTACHMENT_BASE64_BYTES) + fingerprintLength + 8192,
        "窗口捕获超时。",
      )
    } catch (error) {
      if (pipe === active) pipe = undefined
      active.terminate(new Error(failed))
      // UIA is an optional read. A hung provider is killed before we take the
      // requested screenshot in a fresh host, never before retrying an input.
      if (
        tree &&
        !closed &&
        !signal.aborted &&
        error instanceof Error &&
        (error.message === "窗口捕获超时。" || error.message === cleanupFailed)
      )
        return "none"
      if (!signal.aborted) lost()
      throw error
    } finally {
      signal.removeEventListener("abort", abort)
      busy = false
    }
    signal.throwIfAborted()
    if (closed) throw new Error("窗口捕获已关闭。")
    if (line === "locked") throw new Error("请先解锁 Windows 并返回交互桌面。")
    if (line === "gone") throw new Error(unavailable)
    if (tree && ["empty", "unsupported", "error"].includes(line)) return "none"
    if (line === "empty" || line === "unsupported" || line === "blocked") throw new UnsupportedCapture()
    if (line === "error") throw new Error("Windows 无法读取目标窗口。")
    return line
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
    checkPolicy: policy?.check,
    async apps(signal) {
      if (selected) throw new Error(unavailable)
      const rules = policy?.policy
      const rows = parseApps(await request(rules ? "apps policy" : "apps", signal), !!rules)
      apps = []
      for (const row of rows) {
        const cap = !rules ? undefined : row.identity ? await ceiling(rules, row.identity, signal) : "deny"
        signal.throwIfAborted()
        if (cap !== "deny") apps.push({ ...row, identity: undefined, cap })
      }
      windows = []
      return apps.map(({ id, label, cap }) => ({ id, label, ...(cap && { cap }) }))
    },
    async windows(appID, signal) {
      const app = apps.find((item) => item.id === appID)
      if (!app || selected) throw new Error(unavailable)
      windows = parseList(await request("list " + app.id, signal)).filter(
        (item) => item.pid === appID && item.stamp === app.stamp,
      )
      return windows.map(({ choice }) => (app.cap ? { ...choice, cap: app.cap } : choice))
    },
    async highlight(windowID, signal) {
      const target = selected ?? windows.find((item) => item.choice.id === windowID)
      if (!target || target.choice.id !== windowID || marked) throw new Error(unavailable)
      // Bind initial approval to the title actually shown in the picker.
      // A previously granted window can legitimately navigate between reads.
      const title = selected ? "" : " " + target.choice.bounds.split(",")[6]
      if ((await request("select " + target.identity + title, signal)) !== "selected") throw new Error(unavailable)
      signal.throwIfAborted()
      marked = true
      selected = target
      apps = []
      windows = []
    },
    unhighlight() {
      marked = false
      pipe?.cancel(new Error("电脑操作已暂停。"))
      pipe = undefined
    },
    async guide(windowID, point, signal) {
      const target = selected
      if (!marked || !target || target.choice.id !== windowID) return false
      if (!point) return (await request("guide -", signal)) === "guide-cleared"
      const xy = [point.x, point.y]
      if (xy.some((n) => !Number.isInteger(n) || n < 0 || n > 999)) return false
      const observed = parseWindow(windowID + "," + point.bounds)
      if (observed.identity !== target.identity) return false
      return (
        (await request("guide " + target.identity + " " + point.bounds + " " + xy.join(","), signal)) === "guide-ready"
      )
    },
    async controls(windowID, signal, offset) {
      if (!Number.isInteger(offset) || offset < 0 || offset >= 384) throw new Error(invalid)
      const target = marked && selected
      if (!target || target.choice.id !== windowID) return
      const response = await request("controls " + target.identity + (offset ? " " + offset : ""), signal)
      if (response === "none") return
      const more = response.endsWith("|+")
      const line = more ? response.slice(0, -2) : response
      const [, row] = line.split("|", 2)
      if (!row) return
      const reported = parseWindow(row)
      if (reported.identity !== target.identity) throw new Error(unavailable)
      const elements = line === "tree|" + row ? [] : parseTree(line, row)
      if (!elements) return
      return { bounds: reported.choice.bounds, elements, more }
    },
    async preview(windowID, signal) {
      const target = selected ?? windows.find((item) => item.choice.id === windowID)
      if (!target || target.choice.id !== windowID) throw new Error(unavailable)
      selected = target
      apps = []
      windows = []
      return parseCapture(
        await request("preview " + target.identity, signal),
        target,
        false,
        undefined,
        undefined,
        true,
      )
    },
    async probe(windowID, signal) {
      const target = selected
      if (!target || target.choice.id !== windowID) throw new Error(unavailable)
      return parseCapture(await request("probe " + target.identity, signal), target, true)
    },
    async observe(windowID, signal, region, controls, offset = 0) {
      if (!Number.isInteger(offset) || offset < 0 || offset >= 384) throw new Error(invalid)
      const target = selected ?? windows.find((item) => item.choice.id === windowID)
      if (!target || target.choice.id !== windowID) throw new Error(unavailable)
      const crop = region === undefined ? undefined : { ...region }
      if (crop !== undefined && !validComputerRegion(crop)) throw new Error("截图区域超出窗口范围。")
      const suffix = crop ? " " + [crop.x, crop.y, crop.width, crop.height].join(",") : ""
      selected = target
      apps = []
      windows = []
      const tree =
        !crop && controls === true
          ? await request("controls " + target.identity + (offset ? " " + offset : ""), signal)
          : undefined
      return parseCapture(await request("observe " + target.identity + suffix, signal), target, false, crop, tree)
    },
    async close() {
      close()
    },
  }
}

export const openDriver: OpenDriver = (disconnected, signal) =>
  connectNative(() => nativeHost(captureScript), disconnected, signal, 12000, localPolicy())
