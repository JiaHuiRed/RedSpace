import { invokable, clickVariants, isSelectionKey, nativeKeys, validNativeText, type ClickVariant } from "./actions"
import type { ControlEvidence } from "./window-watch"

type Point = { x: number; y: number; width: number; height: number }
export type NativeAction =
  | ({ kind: "click"; variant?: ClickVariant } & Point)
  | ({ kind: "scroll"; delta: number } & Point)
  | { kind: "type"; text: string; replace?: boolean; guardEnter?: true }
  | { kind: "key"; key: string; guardEnter?: true }

function invalid(): never {
  throw new Error("窗口操作参数或控件已失效，请重新观察")
}

// Only printable ASCII tokens on stdin. The host never interpolates titles, labels or user text into executable source.
export function encodeAction(action: NativeAction, bounds: string, evidence: ControlEvidence | undefined) {
  if (
    bounds.length > 5800 ||
    !/^-?\d{1,10},-?\d{1,10},(?:[1-9]\d{0,9},){4}[A-Za-z0-9+/]+={0,2},\d{1,19},[A-Za-z0-9+/]+={0,2},\d{2,3}$/.test(
      bounds,
    )
  )
    invalid()
  const runtime = /^-?\d{1,10}(?:\/-?\d{1,10}){0,63}$/
  let control = "none"
  if (evidence) {
    const { id, role, name, password, enabled, focused, scrollID, scrollPercent, checked, selected } = evidence
    if (
      !runtime.test(id) ||
      !/^[A-Z][A-Za-z]{1,40}$/.test(role) ||
      name.length > 512 ||
      password ||
      !enabled ||
      (scrollID !== undefined && !runtime.test(scrollID)) ||
      (scrollPercent !== undefined &&
        (!scrollID ||
          !Number.isFinite(scrollPercent) ||
          scrollPercent < 0 ||
          scrollPercent > 100 ||
          Number(scrollPercent.toFixed(6)) !== scrollPercent)) ||
      (checked !== undefined && typeof checked !== "boolean") ||
      (selected !== undefined && typeof selected !== "boolean")
    )
      invalid()
    control = ["control", id, role, Buffer.from(name).toString("base64"), 0, 1, focused ? 1 : 0, scrollID].join("|")
    if (scrollPercent !== undefined || checked !== undefined || selected !== undefined) {
      control +=
        "|" + [scrollPercent, checked === undefined ? "" : +checked, selected === undefined ? "" : +selected].join("|")
    }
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
    } else if (action.variant !== undefined && action.variant !== "single") {
      if (!evidence || !clickVariants.includes(action.variant)) invalid()
      if (action.variant === "invoke" && !invokable(evidence.role)) invalid()
      fields.push(action.variant)
    }
  } else {
    if (!evidence?.focused) invalid()
    if (action.kind === "type") {
      if (!validNativeText(action.text) || !["Edit", "Document"].includes(evidence.role)) invalid()
      if (action.replace !== undefined && typeof action.replace !== "boolean") invalid()
      if (action.guardEnter) {
        if (action.replace || evidence.role !== "Edit") invalid()
        fields[1] = "draft"
      }
      if (action.replace) {
        if (evidence.role !== "Edit") invalid()
        fields[1] = "replace"
      }
      fields.push(Buffer.from(action.text).toString("base64"))
    } else if (action.kind === "key" && nativeKeys.some((key) => key === action.key)) {
      if (isSelectionKey(action.key) && evidence.role !== "Edit") invalid()
      if (action.guardEnter) {
        if (action.key !== "Enter" || evidence.role !== "Edit") invalid()
        fields[1] = "submit"
      }
      fields.push(action.key)
    } else invalid()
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
  [DllImport("user32.dll", ExactSpelling=true)] static extern uint GetClassLongW(IntPtr hwnd, int index);
  [DllImport("user32.dll", ExactSpelling=true)] static extern IntPtr SendMessageTimeoutW(IntPtr hwnd, uint msg,
    IntPtr w, IntPtr l, uint flags, uint timeout, out IntPtr result);

  // Only an explicit revalidation failure before the first side effect can be
  // reported as not sent. A partial pair, UIA exception or lost response is unknown.
  static bool touched;
  static bool Post(IntPtr hwnd, uint message, IntPtr w, IntPtr l) {
    if (!PostMessageW(hwnd, message, w, l)) return false;
    touched = true;
    return true;
  }

  static bool Unmodified() {
    return GetAsyncKeyState(16) >= 0 && GetAsyncKeyState(17) >= 0 && GetAsyncKeyState(18) >= 0 &&
      GetAsyncKeyState(91) >= 0 && GetAsyncKeyState(92) >= 0;
  }

  static bool SameWindow(IntPtr target, uint thread, uint owner, string bounds) {
    Rect rect;
    var title = new StringBuilder(1024);
    int n = GetWindowText(target, title, title.Capacity);
    if (n < 1 || n >= 1023 || !GetWindowRect(target, out rect) || !IsWindowEnabled(target)) return false;
    var cls = new StringBuilder(256);
    if (GetClassName(target, cls, cls.Capacity) <= 0) return false;
    var fields = bounds.Split(',');
    if (fields.Length != 10) return false;
    // Origin can move. Recipient() uses the current physical client rectangle;
    // size, DPI, owner, title, process lifetime and class must all match.
    using (var process = System.Diagnostics.Process.GetProcessById(checked((int)owner))) {
      var current = String.Join(",", fields[0], fields[1], rect.Right - rect.Left, rect.Bottom - rect.Top, owner, thread,
        Convert.ToBase64String(Encoding.UTF8.GetBytes(title.ToString())), process.StartTime.ToFileTimeUtc(),
        Convert.ToBase64String(Encoding.UTF8.GetBytes(cls.ToString())), GetDpiForWindow(target));
      return current == bounds && !process.HasExited && Sample(target, owner, thread) == "ok" && Unmodified();
    }
  }

  static bool Usable(IntPtr hwnd, IntPtr target, uint owner) {
    return Inside(hwnd, target, owner) && IsWindowEnabled(hwnd) && IsWindowVisible(hwnd);
  }

  static bool Click(IntPtr target, uint thread, uint owner, string bounds, string query, string proof, string variant) {
    Point screen;
    Rect area;
    var child = Recipient(target, owner, query, out screen);
    if (variant != null) {
      if (proof == "none" || (variant != "double" && variant != "right") ||
          (variant == "double" && (GetClassLongW(child, -26) & 8) == 0) ||
          Inspect(query, target, thread, owner) != proof || Recipient(target, owner, query, out screen) != child) return false;
    }
    if (!Usable(child, target, owner) || !GetClientRect(child, out area) || !ScreenToClient(child, ref screen) ||
        screen.X < 0 || screen.X >= area.Right || screen.Y < 0 || screen.Y >= area.Bottom ||
        screen.X > 32767 || screen.Y > 32767 || !SameWindow(target, thread, owner, bounds)) return false;
    var lParam = new IntPtr((screen.Y << 16) | screen.X);
    // CS_DBLCLKS recipients get one explicit double-click, never two independently actionable clicks.
    bool right = variant == "right";
    uint down = right ? 0x0204u : variant == "double" ? 0x0203u : 0x0201u;
    return Post(child, down, new IntPtr(right ? 2 : 1), lParam) &&
      Inside(child, target, owner) && Post(child, right ? 0x0205u : 0x0202u, IntPtr.Zero, lParam);
  }

  static bool Scroll(IntPtr target, uint thread, uint owner, string bounds, string query, string[] control, string delta) {
    ScrollAmount amount;
    switch (delta) {
      case "-2": amount = ScrollAmount.LargeDecrement; break;
      case "-1": amount = ScrollAmount.SmallDecrement; break;
      case "1": amount = ScrollAmount.SmallIncrement; break;
      case "2": amount = ScrollAmount.LargeIncrement; break;
      default: return false;
    }
    string id, percent;
    var item = AtPoint(target, owner, query, out id, out percent);
    if (String.IsNullOrEmpty(id) || id != control[7] || percent != (control.Length > 8 ? control[8] : "") ||
        percent == (delta[0] == '-' ? "0" : "100")) return false;
    var root = Id(AutomationElement.FromHandle(target));
    for (int depth = 0; item != null && depth < 32; depth++) {
      if (!Owned(item, target, owner)) return false;
      string current = Id(item);
      if (current == id) {
        object pattern;
        if (!item.Current.IsEnabled || !item.TryGetCurrentPattern(ScrollPattern.Pattern, out pattern)) return false;
        var scroll = (ScrollPattern)pattern;
        if (!scroll.Current.VerticallyScrollable || !SameWindow(target, thread, owner, bounds)) return false;
        touched = true;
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
    return Post(hwnd, 0x0100, new IntPtr(vk), new IntPtr(flags)) &&
      Inside(hwnd, target, owner) && Post(hwnd, 0x0101, new IntPtr(vk), new IntPtr(flags | unchecked((int)0xC0000000)));
  }

  // Only scalar messages to a native EDIT. No text, shared buffers or desktop modifiers.
  const uint WM_GETTEXTLENGTH = 0xE, EM_GETSEL = 0xB0, EM_SETSEL = 0xB1, EM_GETPASSWORDCHAR = 0xD2;
  static uint Edit(IntPtr hwnd, uint msg, int start = 0, int end = 0) {
    IntPtr result;
    if (SendMessageTimeoutW(hwnd, msg, new IntPtr(start), new IntPtr(end), 0x23, 150, out result) == IntPtr.Zero)
      throw new InvalidOperationException();
    return unchecked((uint)result.ToInt64());
  }

  static bool SameEdit(IntPtr target, uint thread, uint owner, IntPtr focus) {
    var cls = new StringBuilder(256);
    return Usable(focus, target, owner) && IsWindowUnicode(focus) &&
      GetClassName(focus, cls, cls.Capacity) != 0 && cls.ToString().Equals("EDIT", StringComparison.OrdinalIgnoreCase) &&
      (GetWindowLong(focus, -16) & 32) == 0 && Edit(focus, EM_GETPASSWORDCHAR) == 0 && Focus(target, thread, owner) == focus;
  }

  static string Select(IntPtr target, uint thread, uint owner, IntPtr focus, string bounds, string proof, string key) {
    if (!SameEdit(target, thread, owner, focus)) return "rejected";
    uint length = Edit(focus, WM_GETTEXTLENGTH), range = Edit(focus, EM_GETSEL);
    int start = (int)(range & 65535), end = (int)(range >> 16);
    // EM_GETSEL's packed result cannot represent long selections or caret direction.
    if (length == 0 || length >= 65535 || start > end || end > length) return "rejected";
    switch (key) {
      case "Ctrl+A": start = 0; end = (int)length; break;
      case "Shift+ArrowLeft": start--; break;
      case "Shift+ArrowRight": end++; break;
      default: return "rejected";
    }
    if (start < 0 || end > length || Inspect("focus", target, thread, owner) != proof ||
        Edit(focus, WM_GETTEXTLENGTH) != length || Edit(focus, EM_GETSEL) != range || !SameEdit(target, thread, owner, focus) ||
        !SameWindow(target, thread, owner, bounds)) return "rejected";
    bool left = key == "Shift+ArrowLeft";
    touched = true;
    Edit(focus, EM_SETSEL, left ? end : start, left ? start : end);
    return Inspect("focus", target, thread, owner) == proof && Edit(focus, WM_GETTEXTLENGTH) == length &&
      Edit(focus, EM_GETSEL) == ((uint)end << 16 | (uint)start) && SameEdit(target, thread, owner, focus) &&
      SameWindow(target, thread, owner, bounds) ? "matched" : "rejected";
  }

  static bool SingleLine(string text) {
    if (text.Length == 0 || text.Length > 256) return false;
    foreach (char c in text) {
      var category = Char.GetUnicodeCategory(c);
      if (Char.IsControl(c) || Char.IsSurrogate(c) || category == UnicodeCategory.Format ||
        category == UnicodeCategory.LineSeparator || category == UnicodeCategory.ParagraphSeparator) return false;
    }
    return true;
  }

  static bool TypeText(IntPtr target, uint thread, uint owner, IntPtr focus, string text, string proof) {
    if (!SingleLine(text) || !IsWindowUnicode(focus)) return false;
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
        !Post(focus, 0x0102, new IntPtr((int)c), new IntPtr(1))) return false;
    }
    return true;
  }

  // Local, transient evidence only. Unsupported properties must not look like an empty field.
  static string EditValue(IntPtr target, uint thread, uint owner, IntPtr focus, string id) {
    try {
      if (Focus(target, thread, owner) != focus) return null;
      bool masked;
      object pattern;
      var item = Keyboard(focus, target, owner, out masked);
      if (item == null || masked || Id(item) != id ||
          Read<ControlType>(item, AutomationElement.ControlTypeProperty) != ControlType.Edit ||
          !Read<bool>(item, AutomationElement.IsEnabledProperty) || Read<bool>(item, AutomationElement.IsOffscreenProperty) ||
          !item.TryGetCurrentPattern(ValuePattern.Pattern, out pattern) || ((ValuePattern)pattern).Current.IsReadOnly ||
          Read<bool>(item, AutomationElement.IsPasswordProperty) || Focus(target, thread, owner) != focus) return null;
      var value = Read<string>(item, ValuePattern.ValueProperty);
      return value.Length <= 2048 && !value.Contains("\n") && !value.Contains("\r") ? value : null;
    } catch (Exception) { return null; }
  }

  // The only permitted difference is inserting the whole text at one caret or over one selection.
  static bool MatchesEdit(string before, string after, string text) {
    int kept = after.Length - text.Length;
    if (after == before || kept < 0 || kept > before.Length) return false;
    for (int start = 0; start <= kept; start++) {
      if (start > 0 && before[start - 1] != after[start - 1]) break;
      int suffix = kept - start;
      if (String.CompareOrdinal(after, start, text, 0, text.Length) == 0 &&
          String.CompareOrdinal(after, start + text.Length, before, before.Length - suffix, suffix) == 0) return true;
    }
    return false;
  }

  // The same Edit can be rewritten by the app while Enter awaits approval.
  // Keep the exact readback only inside this watcher, for one dispatch.
  sealed class Draft {
    public string Proof, Value, Bounds;
    public IntPtr Field;
    public readonly System.Diagnostics.Stopwatch Age = System.Diagnostics.Stopwatch.StartNew();
  }
  static Draft pendingEnter;

  static string TypeAndVerify(IntPtr target, uint thread, uint owner, IntPtr focus, string bounds, string proof,
                              string[] control, string text, bool guardEnter) {
    var before = control[2] == "Edit" ? EditValue(target, thread, owner, focus, control[1]) : null;
    if (guardEnter && before == null) return "rejected";
    if (Inspect("focus", target, thread, owner) != proof || !SameWindow(target, thread, owner, bounds) ||
        !TypeText(target, thread, owner, focus, text, proof)) return "rejected";

    // WM_CHAR is asynchronous. Only re-read the same control, never post the text again.
    string previous = null;
    bool changed = false;
    for (int attempt = 0; attempt < 3; attempt++) {
      System.Threading.Thread.Sleep(30 << attempt);
      if (!SameWindow(target, thread, owner, bounds)) return "rejected";
      var after = before == null ? null : EditValue(target, thread, owner, focus, control[1]);
      if (Inspect("focus", target, thread, owner) != proof || Focus(target, thread, owner) != focus ||
          !SameWindow(target, thread, owner, bounds)) return "rejected";
      if (after == null) return "sent";
      if (after == previous && MatchesEdit(before, after, text)) {
        if (guardEnter) pendingEnter = new Draft { Proof = proof, Value = after, Bounds = bounds, Field = focus };
        return "matched";
      }
      changed |= after != before;
      previous = after;
    }
    return changed ? "sent" : "unchanged";
  }

  static bool Invoke(IntPtr target, uint thread, uint owner, string bounds, string query, string proof, string[] control) {
    if (control.Length < 8 || (control[2] != "Button" && control[2] != "MenuItem" && control[2] != "Hyperlink")) return false;
    string scroll, percent;
    object pattern;
    var item = AtPoint(target, owner, query, out scroll, out percent);
    if (item == null || !Owned(item, target, owner) || Id(item) != control[1] || !item.Current.IsEnabled ||
        item.Current.IsOffscreen || !item.TryGetCurrentPattern(InvokePattern.Pattern, out pattern) ||
        Inspect(query, target, thread, owner) != proof || !SameWindow(target, thread, owner, bounds)) return false;
    touched = true;
    ((InvokePattern)pattern).Invoke();
    return true;
  }

  // One pending approval inside this watcher only. Neither the old value nor a
  // derivative of it leaves the native process. Heartbeats keep the snapshot.
  sealed class Replacement {
    public string Proof, Value;
    public bool Checked;
    public readonly System.Diagnostics.Stopwatch Age = System.Diagnostics.Stopwatch.StartNew();
  }
  static Replacement replacement;
  static string CheckReplacement(IntPtr target, uint thread, uint owner, bool begin) {
    var prior = replacement;
    replacement = null;
    var proof = Inspect("focus", target, thread, owner);
    var control = proof.Split('|');
    if (control.Length < 8 || control[2] != "Edit" || control[4] != "0" || control[5] != "1" || control[6] != "1")
      return "none";
    var value = EditValue(target, thread, owner, Focus(target, thread, owner), control[1]);
    if (value == null || (!begin && (prior == null || prior.Checked || prior.Proof != proof || prior.Value != value)))
      return "none";
    replacement = begin ? new Replacement { Proof = proof, Value = value } : prior;
    replacement.Checked = !begin;
    return proof;
  }

  static string Replace(IntPtr target, uint thread, uint owner, IntPtr focus, string bounds, string proof,
                        string[] control, string text) {
    if (replacement == null || !replacement.Checked || replacement.Proof != proof ||
        control[2] != "Edit" || !SingleLine(text)) return "rejected";
    var before = EditValue(target, thread, owner, focus, control[1]);
    if (before == null || before != replacement.Value) return "rejected";
    object pattern;
    bool masked;
    var item = Keyboard(focus, target, owner, out masked);
    if (item == null || masked || Id(item) != control[1] || !item.TryGetCurrentPattern(ValuePattern.Pattern, out pattern) ||
        ((ValuePattern)pattern).Current.IsReadOnly || Inspect("focus", target, thread, owner) != proof ||
        EditValue(target, thread, owner, focus, control[1]) != before || !SameWindow(target, thread, owner, bounds)) return "rejected";
    // Re-applying the same value could fire preview, save or search handlers.
    if (before == text) return "already";
    touched = true;
    ((ValuePattern)pattern).SetValue(text);
    if (EditValue(target, thread, owner, focus, control[1]) != text || !SameWindow(target, thread, owner, bounds) ||
        Inspect("focus", target, thread, owner) != proof) return "unknown";
    return "matched";
  }

  static string Dispatch(string command, IntPtr target, uint thread, uint owner) {
    touched = false;
    string result;
    try { result = Perform(command, target, thread, owner); }
    catch (Exception) { result = "rejected"; }
    return result == "rejected" && touched ? "unknown" : result;
  }

  static string Perform(string command, IntPtr target, uint thread, uint owner) {
      var draft = pendingEnter;
      pendingEnter = null;
      var fields = command.Split(' ');
      string kind = fields[1], bounds = fields[2], proof = fields[3];
      bool keyboard = kind == "type" || kind == "key" || kind == "replace" || kind == "draft" || kind == "submit";
      int length = keyboard ? 5 : kind == "click" ? (fields.Length == 9 ? 9 : 8) : kind == "scroll" ? 9 : 0;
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
        case "click":
          sent = length == 9 && fields[8] == "invoke" ? Invoke(target, thread, owner, bounds, query, proof, control)
            : Click(target, thread, owner, bounds, query, proof, length == 8 ? null : fields[8]);
          break;
        case "scroll": sent = Scroll(target, thread, owner, bounds, query, control, fields[8]); break;
        case "submit":
          if (fields[4] != "Enter" || draft == null || draft.Age.ElapsedMilliseconds >= 60000 ||
              draft.Proof != proof || draft.Field != focus || draft.Bounds != bounds || control[2] != "Edit" ||
              EditValue(target, thread, owner, focus, control[1]) != draft.Value ||
              Inspect("focus", target, thread, owner) != proof || Focus(target, thread, owner) != focus ||
              !SameWindow(target, thread, owner, bounds)) return "rejected";
          sent = Key(focus, target, owner, "Enter"); break;
        case "key":
          if (fields[4].Contains("+"))
            return control[2] == "Edit" ? Select(target, thread, owner, focus, bounds, proof, fields[4]) : "rejected";
          sent = Key(focus, target, owner, fields[4]); break;
        case "replace":
        case "draft":
        case "type":
          if (control[2] != "Edit" && control[2] != "Document") return "rejected";
          var text = new UTF8Encoding(false, true).GetString(Convert.FromBase64String(fields[4]));
          if (kind == "replace") return Replace(target, thread, owner, focus, bounds, proof, control, text);
          return TypeAndVerify(target, thread, owner, focus, bounds, proof, control, text, kind == "draft");
        default: return "rejected";
      }
      return sent ? "sent" : "rejected";
  }
`
