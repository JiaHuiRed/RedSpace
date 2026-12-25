import { guardSource } from "./native-guard"
import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { nativeHost, nativePipe, wireSource, dispatchUnknown } from "./native-wire"
import { isSelectionKey } from "./actions"
import { encodeAction, inputSource, type NativeAction } from "./native-input"

export type ControlEvidence = {
  id: string
  role: string
  name: string
  password: boolean
  enabled: boolean
  focused: boolean
  scrollID?: string
  scrollPercent?: number
  checked?: boolean
  selected?: boolean
}
type ScreenshotPoint = { x: number; y: number; width: number; height: number }
type OnStop = (reason: string, action?: "pause" | "revoke") => void
type DispatchResult = boolean | "matched" | "unchanged" | "already"
export type WindowWatch = (() => void) & {
  check: () => Promise<void>
  inspect: (point?: ScreenshotPoint | "replace-begin" | "replace-check") => Promise<ControlEvidence | undefined>
  dispatch: (
    action: NativeAction,
    bounds: string,
    evidence: ControlEvidence | undefined,
    prepare?: () => void,
  ) => Promise<DispatchResult>
}

// Fixed script. Stdin accepts a decimal HWND, heartbeat, focus/replace checks, screenshot coordinates or a framed action.
// Never query global UIA focus / FromPoint, key contents or password labels. Text verification stays inside the host.
export const watchScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
$refs = @('System.dll', [System.Windows.Automation.AutomationElement].Assembly.Location,
          [System.Windows.Automation.ControlType].Assembly.Location,
          [System.Windows.Rect].Assembly.Location)
Add-Type -ReferencedAssemblies $refs -TypeDefinition @'
using System;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Windows.Automation;
using System.Text;
public static class RedSpaceWindowWatch {
  ${wireSource}
  static int session;
  ${guardSource}
  [StructLayout(LayoutKind.Sequential)] struct Point { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] struct GuiInfo {
    public uint Size, Flags;
    public IntPtr Active, Focus, Capture, MenuOwner, MoveSize, Caret;
    public Rect CaretRect;
  }
  [StructLayout(LayoutKind.Sequential)] struct LastInput { public uint Size, Tick; }
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GuiInfo info);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
  [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr hwnd, ref Point point);
  [DllImport("user32.dll")] static extern IntPtr ChildWindowFromPointEx(IntPtr hwnd, Point point, uint flags);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hwnd, int index);
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput input);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool GetCursorPos(out Point point);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flag);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, uint command);
  delegate bool Visitor(IntPtr hwnd, IntPtr target);
  [DllImport("user32.dll")] static extern bool EnumWindows(Visitor visitor, IntPtr target);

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
    return hwnd != IntPtr.Zero && (hwnd == target || GetAncestor(hwnd, 2) == target || GetAncestor(hwnd, 3) == target);
  }

  // An owned window can block the target even when a different app is active.
  // Check only visibility and owner handles, never titles or controls in the popup.
  static bool NoPopup(IntPtr hwnd, IntPtr target) {
    return hwnd == target || !IsWindowVisible(hwnd) || (GetWindow(hwnd, 4) != target && GetAncestor(hwnd, 3) != target);
  }

  static T Read<T>(AutomationElement element, AutomationProperty property) {
    var value = element.GetCurrentPropertyValue(property, true);
    if (!(value is T)) throw new InvalidOperationException();
    return (T)value;
  }

  static string Id(AutomationElement element) {
    var parts = element.GetRuntimeId();
    if (parts == null || parts.Length == 0 || parts.Length > 64) throw new InvalidOperationException();
    return String.Join("/", Array.ConvertAll(parts, n => n.ToString(CultureInfo.InvariantCulture)));
  }

  static bool Inside(IntPtr hwnd, IntPtr target, uint owner) {
    uint pid;
    return hwnd != IntPtr.Zero && (hwnd == target || GetAncestor(hwnd, 2) == target)
      && GetWindowThreadProcessId(hwnd, out pid) != 0 && pid == owner;
  }

  static bool Owned(AutomationElement element, IntPtr target, uint owner) {
    if (Read<int>(element, AutomationElement.ProcessIdProperty) != owner) return false;
    var handle = element.GetCurrentPropertyValue(AutomationElement.NativeWindowHandleProperty, true);
    return handle == AutomationElement.NotSupported || (int)handle == 0 ||
      Inside(new IntPtr((long)(uint)(int)handle), target, owner);
  }

  static IntPtr Focus(IntPtr target, uint thread, uint owner) {
    var info = new GuiInfo { Size = (uint)Marshal.SizeOf(typeof(GuiInfo)) };
    uint pid;
    if (!GetGUIThreadInfo(thread, ref info) || (info.Flags & 30) != 0 ||
        (info.Active != IntPtr.Zero && info.Active != target) || !Inside(info.Focus, target, owner) ||
        !IsWindowVisible(info.Focus) || GetWindowThreadProcessId(info.Focus, out pid) != thread || pid != owner)
      return IntPtr.Zero;
    return info.Focus;
  }

  // A background thread can retain a focused HWND even when desktop UIA focus belongs
  // to another app. Only native leaf controls can use that HWND as proof on its own.
  static AutomationElement Keyboard(IntPtr focus, IntPtr target, uint owner, out bool password) {
    password = false;
    var root = AutomationElement.FromHandle(focus);
    if (!Owned(root, target, owner) || (uint)Read<int>(root, AutomationElement.NativeWindowHandleProperty) != (uint)focus.ToInt64())
      return null;
    var name = new StringBuilder(256);
    if (GetClassName(focus, name, name.Capacity) == 0) return null;
    var role = Read<ControlType>(root, AutomationElement.ControlTypeProperty);
    var type = name.ToString().ToUpperInvariant();
    if (role == ControlType.Edit && (type == "EDIT" || type.StartsWith("RICHEDIT", StringComparison.Ordinal))) {
      password = (GetWindowLong(focus, -16) & 32) != 0;
      return root;
    }
    if (type == "BUTTON" && (role == ControlType.Button || role == ControlType.CheckBox || role == ControlType.RadioButton))
      return root;
    // A browser or toolkit may share a single HWND across many virtual controls.
    var matches = root.FindAll(TreeScope.Subtree, new PropertyCondition(AutomationElement.HasKeyboardFocusProperty, true));
    if (matches.Count != 1 || !Owned(matches[0], target, owner)) return null;
    var element = matches[0];
    var control = Read<ControlType>(element, AutomationElement.ControlTypeProperty);
    if (control == ControlType.Window || control == ControlType.Pane || control == ControlType.Custom ||
        !Read<bool>(element, AutomationElement.HasKeyboardFocusProperty)) return null;
    return element;
  }

  // Physical GetWindowRect pixels match the PrintWindow capture. Descend only
  // through the selected window's own HWNDs, even if other apps cover the point.
  static IntPtr Recipient(IntPtr target, uint owner, string command, out Point screen) {
    screen = new Point();
    var fields = command.Split(' ');
    if (fields.Length != 5 || fields[0] != "point") return IntPtr.Zero;
    int x = Int32.Parse(fields[1]), y = Int32.Parse(fields[2]), w = Int32.Parse(fields[3]), h = Int32.Parse(fields[4]);
    Rect bounds;
    if (!GetWindowRect(target, out bounds)) return IntPtr.Zero;
    int width = bounds.Right - bounds.Left, height = bounds.Bottom - bounds.Top;
    if (x < 0 || x >= w || y < 0 || y >= h || width <= 0 || height <= 0) return IntPtr.Zero;
    screen = new Point {
      X = bounds.Left + Math.Min(width - 1, (int)Math.Round((double)x * width / w)),
      Y = bounds.Top + Math.Min(height - 1, (int)Math.Round((double)y * height / h))
    };
    var recipient = target;
    for (int depth = 0; ; depth++) {
      var client = screen;
      if (depth == 32 || !ScreenToClient(recipient, ref client)) return IntPtr.Zero;
      var child = ChildWindowFromPointEx(recipient, client, 7);
      if (child == recipient) return recipient;
      if (!Inside(child, target, owner)) return IntPtr.Zero;
      recipient = child;
    }
  }

  static AutomationElement AtPoint(IntPtr target, uint owner, string command, out string scroll, out string percent) {
    scroll = percent = "";
    Point screen;
    var recipient = Recipient(target, owner, command, out screen);
    if (recipient == IntPtr.Zero) return null;
    // Stay inside the target's subtree. Ambiguous overlapping siblings and unverified
    // native recipients must never authorize an automatic click.
    var current = AutomationElement.FromHandle(target);
    if ((uint)Read<int>(current, AutomationElement.NativeWindowHandleProperty) != (uint)target.ToInt64()) return null;
    var walker = TreeWalker.ControlViewWalker;
    var native = target;
    int budget = 768;
    for (int depth = 0; depth < 32; depth++) {
      if (!Owned(current, target, owner)) return null;
      var handle = current.GetCurrentPropertyValue(AutomationElement.NativeWindowHandleProperty, true);
      if (handle is int && (int)handle != 0) native = new IntPtr((long)(uint)(int)handle);
      object pattern;
      if (current.TryGetCurrentPattern(ScrollPattern.Pattern, out pattern) && ((ScrollPattern)pattern).Current.VerticallyScrollable) {
        scroll = Id(current);
        var value = ((ScrollPattern)pattern).Current.VerticalScrollPercent;
        percent = value >= 0 && value <= 100 ? value.ToString("0.######", CultureInfo.InvariantCulture) : "";
        // Rounding a near-edge position must never certify the exact boundary.
        if (value > 0 && value < 100 && (percent == "0" || percent == "100")) percent = "";
      }
      AutomationElement hit = null;
      for (var item = walker.GetFirstChild(current); item != null; item = walker.GetNextSibling(item)) {
        if (--budget < 0) return null;
        var rect = Read<System.Windows.Rect>(item, AutomationElement.BoundingRectangleProperty);
        if (rect.IsEmpty || screen.X < rect.Left || screen.X >= rect.Right || screen.Y < rect.Top || screen.Y >= rect.Bottom)
          continue;
        if (hit != null || !Owned(item, target, owner)) return null;
        hit = item;
      }
      if (hit == null) return recipient == native ? current : null;
      current = hit;
    }
    return null;
  }

  static string Inspect(string command, IntPtr target, uint thread, uint owner) {
    bool keyboard = command == "focus", password = false;
    var focus = Focus(target, thread, owner);
    string scroll = "", percent = "", check = "", selected = "";
    if (keyboard && focus == IntPtr.Zero) return "none";
    var element = keyboard ? Keyboard(focus, target, owner, out password) : AtPoint(target, owner, command, out scroll, out percent);
    if (element == null || Read<bool>(element, AutomationElement.IsOffscreenProperty)) return "none";
    if (keyboard && !Read<bool>(element, AutomationElement.IsKeyboardFocusableProperty)) return "none";
    var id = Id(element);
    var type = Read<ControlType>(element, AutomationElement.ControlTypeProperty);
    var role = type.ProgrammaticName;
    if (!role.StartsWith("ControlType.", StringComparison.Ordinal)) return "none";
    // Windows button providers omit IsPassword. Accept this only for a non-editable
    // point target. Keyboard and value access always require an explicit property.
    var mask = element.GetCurrentPropertyValue(AutomationElement.IsPasswordProperty, true);
    if (mask is bool) password |= (bool)mask;
    else {
      object pattern;
      if (keyboard || mask != AutomationElement.NotSupported ||
          (type != ControlType.Button && type != ControlType.CheckBox && type != ControlType.RadioButton) ||
          element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern) ||
          element.TryGetCurrentPattern(TextPattern.Pattern, out pattern)) return "none";
    }
    var enabled = Read<bool>(element, AutomationElement.IsEnabledProperty);
    var focused = keyboard || Read<bool>(element, AutomationElement.HasKeyboardFocusProperty);
    // An unlabelled Win32 EDIT can expose its live text as Name. Only an independent,
    // visible text label in the granted window can identify an input for automatic approval.
    string label = "";
    if (!password && (type == ControlType.Edit || type == ControlType.ComboBox || type == ControlType.Spinner ||
        type == ControlType.Document)) {
      var by = element.GetCurrentPropertyValue(AutomationElement.LabeledByProperty, true) as AutomationElement;
      if (by != null) {
        var h = by.GetCurrentPropertyValue(AutomationElement.NativeWindowHandleProperty, true);
        if (h is int && Inside(new IntPtr((long)(uint)(int)h), target, owner) && Owned(by, target, owner) &&
            Read<ControlType>(by, AutomationElement.ControlTypeProperty) == ControlType.Text &&
            !Read<bool>(by, AutomationElement.IsOffscreenProperty))
          label = Read<string>(by, AutomationElement.NameProperty);
      }
    } else if (!password) label = Read<string>(element, AutomationElement.NameProperty);
    if (!password) {
      var toggle = element.GetCurrentPropertyValue(TogglePattern.ToggleStateProperty, true);
      if (Object.Equals(toggle, ToggleState.On)) check = "1";
      if (Object.Equals(toggle, ToggleState.Off)) check = "0";
      var selection = element.GetCurrentPropertyValue(SelectionItemPattern.IsSelectedProperty, true);
      if (selection is bool) selected = (bool)selection ? "1" : "0";
    }
    if (label.Length > 512 || id != Id(element) || (keyboard && Focus(target, thread, owner) != focus)) return "none";
    var proof = String.Join("|", "control", id, role.Substring(12), Convert.ToBase64String(Encoding.UTF8.GetBytes(label)),
      password ? "1" : "0", enabled ? "1" : "0", focused ? "1" : "0", scroll);
    if (password || (percent == "" && check == "" && selected == "")) return proof;
    return String.Join("|", proof, percent, check, selected);
  }

  static LastInput input = new LastInput { Size = (uint)Marshal.SizeOf(typeof(LastInput)) };
  static bool first = true, foregroundTarget;
  static string status = "ok";
  static string Sample(IntPtr target, uint owner, uint thread) {
    if (status == "ok") status = Observe(target, owner, thread);
    return status;
  }

  static string Observe(IntPtr target, uint owner, uint thread) {
    uint pid;
    uint affinity;
    if (!Unlocked()) return "locked";
    if (GetWindowDisplayAffinity(target, out affinity) ? affinity != 0 : (GetWindowLong(target, -20) & 0x80000) != 0) return "blocked";
    if (thread == 0 || owner == 0 || ProtectedWindow(target, owner) || !IsWindow(target) || !IsWindowVisible(target) || IsIconic(target)
        || GetAncestor(target, 2) != target || GetWindowThreadProcessId(target, out pid) != thread || pid != owner) return "gone";
    if (!IsWindowEnabled(target) || !EnumWindows(NoPopup, target)) return "blocked";
    var info = new GuiInfo { Size = (uint)Marshal.SizeOf(typeof(GuiInfo)) };
    if (!GetGUIThreadInfo(thread, ref info)) return "failed";
    if ((info.Flags & 30) != 0 && (info.Active == IntPtr.Zero || Target(info.Active, target) ||
        Target(info.MenuOwner, target) || Target(info.MoveSize, target))) return "blocked";
    var before = input.Tick;
    Point cursor;
    if (!GetLastInputInfo(ref input) || !GetCursorPos(out cursor)) return "failed";
    var foreground = GetForegroundWindow();
    if (foreground == IntPtr.Zero || !IsWindow(foreground)) return "failed";
    var active = Target(foreground, target);
    if (active && foreground != target) return "blocked";
    if (!first && active && (!foregroundTarget || input.Tick != before)) return "busy";
    // The input clock is desktop-wide. Typing elsewhere while hovering a background
    // window must not count as interacting with it. Check only physical mouse buttons.
    if (GetAsyncKeyState(1) < 0 || GetAsyncKeyState(2) < 0 || GetAsyncKeyState(4) < 0 ||
        GetAsyncKeyState(5) < 0 || GetAsyncKeyState(6) < 0) {
      var under = WindowFromPoint(cursor);
      if (under == IntPtr.Zero) return "failed";
      if (Target(under, target) || Target(info.Capture, target)) return "busy";
    }
    first = false;
    foregroundTarget = active;
    return "ok";
  }

  ${inputSource}

  public static void Run() {
    if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero) throw new InvalidOperationException();
    System.Threading.Thread.CurrentThread.CurrentCulture = CultureInfo.InvariantCulture;
    using (var self = System.Diagnostics.Process.GetCurrentProcess()) session = self.SessionId;
    if (!Wire.Hello("watch")) return;
    var start = Wire.ReadCommand(false);
    if (start == null || !start.StartsWith("watch ", StringComparison.Ordinal)) return;
    var target = new IntPtr(unchecked((int)UInt32.Parse(start.Substring(6))));
    uint owner;
    var thread = GetWindowThreadProcessId(target, out owner);
    string command = "check";
    do {
      string response = "ok";
      // An expired observation or cancelled approval may not reach dispatch.
      if (replacement != null && replacement.Age.ElapsedMilliseconds >= 90000) replacement = null;
      if (pendingEnter != null && pendingEnter.Age.ElapsedMilliseconds >= 60000) pendingEnter = null;
      Sample(target, owner, thread);
      if (status == "ok" && command != "check") {
        var send = command.StartsWith("send ", StringComparison.Ordinal);
        try {
          if (command == "replace-begin" || command == "replace-check")
            response = CheckReplacement(target, thread, owner, command == "replace-begin");
          else response = send ? Dispatch(command, target, thread, owner) : Inspect(command, target, thread, owner);
        }
        catch (Exception) { response = send ? "unknown" : "none"; }
        finally {
          if (command != "replace-begin" && command != "replace-check") replacement = null;
        }
        Sample(target, owner, thread);
      }
      Wire.Reply(status == "ok" ? response : status);
      if (status != "ok") return;
    } while ((command = Wire.ReadCommand(true)) != null);
  }
}
'@
[RedSpaceWindowWatch]::Run()
`

const failed = "窗口监视失效，请重新授权"

function runtimeID(text: string) {
  const parts = text.split("/")
  return (
    parts.length <= 64 &&
    parts.every((part) => {
      const n = Number(part)
      return Number.isInteger(n) && n >= -2147483648 && n <= 2147483647 && String(n) === part
    })
  )
}

function control(line: string): ControlEvidence | undefined {
  if (line.length > 5000) return
  const fields = line.split("|")
  if (fields.length !== 8 && fields.length !== 11) return
  const [kind, id, role, encoded, password, enabled, focused, scrollID, percent, checked, selected] = fields
  if (kind !== "control" || !runtimeID(id) || !/^[A-Z][A-Za-z]{1,40}$/.test(role)) return
  if (fields.length === 11) {
    if (password === "1" || !(percent || checked || selected)) return
    if (percent && (!scrollID || !/^(?:100|(?:0|[1-9]\d?)(?:\.\d{0,5}[1-9])?)$/.test(percent))) return
    if (![checked, selected].every((flag) => flag === "" || flag === "0" || flag === "1")) return
  }
  if (scrollID && !runtimeID(scrollID)) return
  if (![password, enabled, focused].every((flag) => flag === "0" || flag === "1")) return
  if (password === "1" && encoded) return
  const name = Buffer.from(encoded, "base64").toString("utf8")
  if (name.length > 512 || Buffer.from(name, "utf8").toString("base64") !== encoded) return
  return {
    id,
    role,
    name,
    password: password === "1",
    enabled: enabled === "1",
    focused: focused === "1",
    ...(scrollID && { scrollID }),
    ...(percent && { scrollPercent: Number(percent) }),
    ...(checked && { checked: checked === "1" }),
    ...(selected && { selected: selected === "1" }),
  }
}

export async function watchWindow(windowID: string, onStop: OnStop, signal: AbortSignal): Promise<WindowWatch> {
  signal.throwIfAborted()
  if (!/^[1-9][0-9]{0,9}$/.test(windowID) || Number(windowID) > 0xffffffff) throw new Error("无效的窗口 ID")
  if (process.platform !== "win32") throw new Error("窗口监视仅支持 Windows")
  return monitorWindow(nativeHost(watchScript), windowID, onStop, signal)
}

/** @internal One outstanding sample at a time. An explicit check always requests a fresh sample. */
export async function monitorWindow(
  child: ChildProcessWithoutNullStreams,
  windowID: string,
  onStop: OnStop,
  signal: AbortSignal,
  timeout = 1500,
): Promise<WindowWatch> {
  let ready = false
  let stopped: Error | undefined
  type Result = { evidence?: ControlEvidence; sent?: DispatchResult }
  let pending: Promise<Result> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const pipe = nativePipe(child, "watch", (error) => stop(error.message, "revoke"), failed)

  function stop(message: string, action?: "pause" | "revoke"): Error {
    if (stopped) return stopped
    stopped = new Error(message)
    clearTimeout(timer)
    signal.removeEventListener("abort", close)
    pipe.cancel(stopped)
    if (action && ready) onStop(message, action)
    return stopped
  }

  function close() {
    stop("窗口监视已关闭")
  }

  function parse(line: string, kind: string) {
    if (line === "locked") throw stop("桌面已锁定，已暂停电脑操作", "pause")
    if (line === "busy") throw stop("检测到用户正在操作目标窗口，已暂停电脑操作", "pause")
    if (line === "blocked") throw stop("目标窗口被禁用或有弹窗，请检查后恢复电脑操作", "pause")
    if (line === "gone") throw stop("目标窗口已关闭、隐藏或发生变化，已暂停电脑操作", "pause")
    if (line === "unknown") throw new Error(dispatchUnknown)
    const result: Result = {}
    if (kind === "replace") {
      if (line !== "matched" && line !== "already" && line !== "rejected") throw new Error(failed)
      result.sent = line === "rejected" ? false : line
    } else if (kind === "select") {
      if (line !== "matched" && line !== "rejected") throw new Error(failed)
      result.sent = line === "matched" ? line : false
    } else if (kind === "type" && (line === "matched" || line === "unchanged")) {
      result.sent = line
    } else if (kind === "send" || kind === "type") {
      if (line !== "sent" && line !== "rejected") throw new Error(failed)
      result.sent = line === "sent"
    } else if (kind === "focus" || kind === "point") {
      if (line !== "none") {
        const evidence = control(line)
        if (!evidence || (kind === "focus" && (!evidence.focused || evidence.scrollID))) throw new Error(failed)
        result.evidence = evidence
      }
    } else if (line !== "ok") throw new Error(failed)
    return result
  }

  async function probe(command: string, kind = command.split(" ", 1)[0], prepare?: () => void) {
    while (pending) await pending
    if (stopped) throw stopped
    clearTimeout(timer)
    const deadline = command ? 5000 : timeout
    pending = pipe
      .request(command || "check", deadline, 8192, failed, prepare)
      .then((line) => parse(line, kind))
      .catch((error: Error) => {
        stop(error.message, "revoke")
        throw error
      })
      .finally(() => {
        pending = undefined
        if (!stopped) timer = setTimeout(() => void check().catch(() => {}), 100)
      })
    return pending
  }

  async function check() {
    await probe("")
  }

  const inspect: WindowWatch["inspect"] = async (point) => {
    if (!point) return (await probe("focus")).evidence
    if (point === "replace-begin" || point === "replace-check") return (await probe(point, "focus")).evidence
    const { x, y, width, height } = point
    if (
      ![x, y, width, height].every((n) => Number.isInteger(n) && n >= 0 && n <= 2147483647) ||
      x >= width ||
      y >= height
    )
      throw new Error("窗口坐标无效")
    return (await probe(["point", x, y, width, height].join(" "))).evidence
  }

  async function dispatch(
    action: NativeAction,
    bounds: string,
    evidence: ControlEvidence | undefined,
    prepare?: () => void,
  ) {
    const command = encodeAction(action, bounds, evidence)
    if (!command.startsWith("send ") || /[\r\n\0]/.test(command)) throw new Error("窗口操作无效")
    const kind =
      action.kind === "type"
        ? action.replace
          ? "replace"
          : "type"
        : action.kind === "key" && isSelectionKey(action.key)
          ? "select"
          : "send"
    return (await probe(command, kind, prepare)).sent ?? false
  }

  signal.addEventListener("abort", close, { once: true })
  if (signal.aborted) close()
  try {
    if (stopped) throw stopped
    await pipe.request(undefined, 12000)
    signal.throwIfAborted()
    await probe("watch " + windowID)
    ready = true
  } catch (error) {
    close()
    throw error
  }
  return Object.assign(close, { check, inspect, dispatch })
}
