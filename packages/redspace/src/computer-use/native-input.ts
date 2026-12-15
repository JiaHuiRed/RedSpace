import { nativeKeys, validNativeText } from "./actions"
import type { ControlEvidence } from "./window-watch"

type Point = { x: number; y: number; width: number; height: number }
export type NativeAction =
  | ({ kind: "click" } & Point)
  | ({ kind: "scroll"; delta: number } & Point)
  | { kind: "type"; text: string }
  | { kind: "key"; key: string }

function invalid(): never {
  throw new Error("窗口操作参数或控件已失效，请重新观察")
}

// Only printable ASCII tokens on stdin. The host never interpolates titles, labels or user text into executable source.
export function encodeAction(action: NativeAction, bounds: string, evidence: ControlEvidence | undefined) {
  if (bounds.length > 4300 || !/^-?\d{1,10},-?\d{1,10},(?:[1-9]\d{0,9},){4}[A-Za-z0-9+/]+={0,2}$/.test(bounds))
    invalid()
  const runtime = /^-?\d{1,10}(?:\/-?\d{1,10}){0,63}$/
  let control = "none"
  if (evidence) {
    const { id, role, name, password, enabled, focused, scrollID } = evidence
    if (
      !runtime.test(id) ||
      !/^[A-Z][A-Za-z]{1,40}$/.test(role) ||
      name.length > 512 ||
      password ||
      !enabled ||
      (scrollID !== undefined && !runtime.test(scrollID))
    )
      invalid()
    control = ["control", id, role, Buffer.from(name).toString("base64"), 0, 1, focused ? 1 : 0, scrollID].join("|")
  } else if (action.kind !== "click") invalid()
  const fields = ["send", action.kind, bounds, control]
  if (action.kind === "click" || action.kind === "scroll") {
    const { x, y, width, height } = action
    if (
      ![x, y, width, height].every((v) => Number.isInteger(v) && v >= 0 && v <= 0x7fffffff) ||
      x >= width ||
      y >= height
    )
      invalid()
    fields.push(String(x), String(y), String(width), String(height))
    if (action.kind === "scroll") {
      if (!evidence?.scrollID || ![-2, -1, 1, 2].includes(action.delta)) invalid()
      fields.push(String(action.delta))
    }
  } else {
    if (!evidence?.focused) invalid()
    if (action.kind === "type") {
      if (!validNativeText(action.text) || !["Edit", "Document"].includes(evidence.role)) invalid()
      fields.push(Buffer.from(action.text).toString("base64"))
    } else if (action.kind === "key" && nativeKeys.some((key) => key === action.key)) fields.push(action.key)
    else invalid()
  }
  return fields.join(" ")
}

// Compiled inside RedSpaceWindowWatch. All input stays local to the selected window's subtree.
// A partial dispatch is ambiguous. Never try another recipient, input route, or replay.
export const inputSource = String.raw`
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder name, int n);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool IsWindowUnicode(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr hwnd, out Rect rect);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
  [DllImport("user32.dll", ExactSpelling=true)] static extern uint MapVirtualKeyW(uint key, uint type);
  [DllImport("user32.dll", ExactSpelling=true)] static extern bool PostMessageW(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);

  static bool Unmodified() {
    return GetAsyncKeyState(16) >= 0 && GetAsyncKeyState(17) >= 0 && GetAsyncKeyState(18) >= 0 &&
      GetAsyncKeyState(91) >= 0 && GetAsyncKeyState(92) >= 0;
  }

  static bool SameWindow(IntPtr target, uint thread, uint owner, string bounds) {
    Rect rect;
    var title = new StringBuilder(1024);
    int n = GetWindowText(target, title, title.Capacity);
    if (n < 1 || n >= 1023 || !GetWindowRect(target, out rect) || !IsWindowEnabled(target)) return false;
    var current = String.Format(CultureInfo.InvariantCulture, "{0},{1},{2},{3},{4},{5},{6}",
      rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top, owner, thread,
      Convert.ToBase64String(Encoding.UTF8.GetBytes(title.ToString())));
    return current == bounds && Sample(target, owner, thread) == "ok" && Unmodified();
  }

  static bool Usable(IntPtr hwnd, IntPtr target, uint owner) {
    return Inside(hwnd, target, owner) && IsWindowEnabled(hwnd) && IsWindowVisible(hwnd);
  }

  static bool Click(IntPtr target, uint thread, uint owner, string bounds, string query) {
    Point screen;
    Rect area;
    var child = Recipient(target, owner, query, out screen);
    if (!Usable(child, target, owner) || !GetClientRect(child, out area) || !ScreenToClient(child, ref screen) ||
        screen.X < 0 || screen.X >= area.Right || screen.Y < 0 || screen.Y >= area.Bottom ||
        screen.X > 32767 || screen.Y > 32767 || !SameWindow(target, thread, owner, bounds)) return false;
    var lParam = new IntPtr((screen.Y << 16) | screen.X);
    return PostMessageW(child, 0x0201, new IntPtr(1), lParam) &&
      Inside(child, target, owner) && PostMessageW(child, 0x0202, IntPtr.Zero, lParam);
  }

  static bool Scroll(IntPtr target, uint thread, uint owner, string bounds, string query, string expected, string delta) {
    ScrollAmount amount;
    switch (delta) {
      case "-2": amount = ScrollAmount.LargeDecrement; break;
      case "-1": amount = ScrollAmount.SmallDecrement; break;
      case "1": amount = ScrollAmount.SmallIncrement; break;
      case "2": amount = ScrollAmount.LargeIncrement; break;
      default: return false;
    }
    string id;
    var item = AtPoint(target, owner, query, out id);
    if (String.IsNullOrEmpty(id) || id != expected) return false;
    var root = Id(AutomationElement.FromHandle(target));
    for (int depth = 0; item != null && depth < 32; depth++) {
      if (!Owned(item, target, owner)) return false;
      string current = Id(item);
      if (current == id) {
        object pattern;
        if (!item.Current.IsEnabled || !item.TryGetCurrentPattern(ScrollPattern.Pattern, out pattern)) return false;
        var scroll = (ScrollPattern)pattern;
        if (!scroll.Current.VerticallyScrollable || !SameWindow(target, thread, owner, bounds)) return false;
        scroll.ScrollVertical(amount);
        return true;
      }
      if (current == root) break;
      item = TreeWalker.ControlViewWalker.GetParent(item);
    }
    return false;
  }

  static bool Key(IntPtr hwnd, IntPtr target, uint owner, string key) {
    uint vk;
    switch (key) {
      case "Enter": vk = 13; break;
      case "Tab": vk = 9; break;
      case "PageUp": vk = 33; break;
      case "PageDown": vk = 34; break;
      case "End": vk = 35; break;
      case "Home": vk = 36; break;
      case "ArrowLeft": vk = 37; break;
      case "ArrowUp": vk = 38; break;
      case "ArrowRight": vk = 39; break;
      case "ArrowDown": vk = 40; break;
      default: return false;
    }
    var scan = MapVirtualKeyW(vk, 0);
    if (scan == 0 || scan > 255) return false;
    int flags = 1 | ((int)scan << 16) | (vk >= 33 ? 1 << 24 : 0);
    return PostMessageW(hwnd, 0x0100, new IntPtr(vk), new IntPtr(flags)) &&
      Inside(hwnd, target, owner) && PostMessageW(hwnd, 0x0101, new IntPtr(vk), new IntPtr(flags | unchecked((int)0xC0000000)));
  }

  static bool TypeText(IntPtr target, uint thread, uint owner, IntPtr focus, string text, string proof) {
    if (text.Length == 0 || text.Length > 256 || !IsWindowUnicode(focus)) return false;
    foreach (char c in text) {
      var category = Char.GetUnicodeCategory(c);
      if (Char.IsControl(c) || Char.IsSurrogate(c) || category == UnicodeCategory.Format ||
        category == UnicodeCategory.LineSeparator || category == UnicodeCategory.ParagraphSeparator) return false;
    }
    var cls = new StringBuilder(256);
    if (GetClassName(focus, cls, cls.Capacity) == 0) return false;
    string name = cls.ToString();
    bool native = name.Equals("EDIT", StringComparison.OrdinalIgnoreCase) ||
      name.StartsWith("RICHEDIT", StringComparison.OrdinalIgnoreCase);
    // Some applications multiplex several editors on one HWND. Re-read their
    // focused UIA control before each character. A newly masked field also stops a native edit.
    foreach (char c in text) {
      if (native ? (GetWindowLong(focus, -16) & 32) != 0 : Inspect("focus", target, thread, owner) != proof) return false;
      if (!Usable(focus, target, owner) || Focus(target, thread, owner) != focus ||
        Sample(target, owner, thread) != "ok" || !Unmodified() ||
        !PostMessageW(focus, 0x0102, new IntPtr((int)c), new IntPtr(1))) return false;
    }
    return true;
  }

  static string Dispatch(string command, IntPtr target, uint thread, uint owner) {
    try {
      var fields = command.Split(' ');
      string kind = fields[1], bounds = fields[2], proof = fields[3];
      bool keyboard = kind == "type" || kind == "key";
      int length = keyboard ? 5 : kind == "click" ? 8 : kind == "scroll" ? 9 : 0;
      if (fields.Length != length || !SameWindow(target, thread, owner, bounds)) return "rejected";
      string query = keyboard ? "focus" : "point " + String.Join(" ", fields, 4, 4);
      var focus = keyboard ? Focus(target, thread, owner) : IntPtr.Zero;
      string actual;
      try { actual = Inspect(query, target, thread, owner); } catch (Exception) { actual = "none"; }
      if (actual != proof || (actual == "none" && kind != "click")) return "rejected";
      var control = proof.Split('|');
      if (proof != "none" && (control[4] != "0" || control[5] != "1")) return "rejected";
      if (keyboard && (control[6] != "1" || !Usable(focus, target, owner) ||
        Focus(target, thread, owner) != focus || !SameWindow(target, thread, owner, bounds))) return "rejected";
      bool sent;
      switch (kind) {
        case "click": sent = Click(target, thread, owner, bounds, query); break;
        case "scroll": sent = Scroll(target, thread, owner, bounds, query, control[7], fields[8]); break;
        case "key": sent = Key(focus, target, owner, fields[4]); break;
        case "type":
          if (control[2] != "Edit" && control[2] != "Document") return "rejected";
          var text = new UTF8Encoding(false, true).GetString(Convert.FromBase64String(fields[4]));
          sent = TypeText(target, thread, owner, focus, text, proof);
          break;
        default: return "rejected";
      }
      return sent ? "sent" : "rejected";
    } catch (Exception) { return "rejected"; }
  }
`
