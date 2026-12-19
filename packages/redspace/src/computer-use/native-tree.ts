import type { WindowElement } from "./driver"

export const treeBytes = 64 * 1024
const maxItems = 96
const maxDepth = 24
const maxName = 512 // Same as window-watch.inspect. Never compare a truncated name with live UIA evidence.

const named = [
  "Button",
  "CheckBox",
  "RadioButton",
  "SplitButton",
  "Hyperlink",
  "MenuItem",
  "TabItem",
  "TreeItem",
  "ListItem",
  "Group",
]
const containers = ["Pane", "MenuBar", "Menu", "ToolBar", "Tab", "Tree", "List", "Document"]
const fields = ["Edit", "ComboBox", "Spinner"]
const roles = new Set([...named, ...containers, ...fields])

// Embedded in the capture helper. Read only below the selected HWND. A provider may expose
// user input as the accessible name or child text of an editable field, even without Value.
export const treeSource = String.raw`
  static readonly HashSet<string> Named = new HashSet<string> { ${named.map((role) => JSON.stringify(role)).join(", ")} };
  static readonly HashSet<string> Containers = new HashSet<string> { ${containers.map((role) => JSON.stringify(role)).join(", ")} };
  static readonly HashSet<string> Fields = new HashSet<string> { ${fields.map((role) => JSON.stringify(role)).join(", ")} };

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

  sealed class ControlTree {
    public IntPtr Window;
    public Target Target;
    public uint Owner;
    public StringBuilder Output;
    readonly HashSet<string> seen = new HashSet<string>();
    readonly Stopwatch elapsed = Stopwatch.StartNew();
    public int Skip;
    public bool Full;
    // Every budget stop, including elapsed time or an empty partial page,
    // prevents the caller from inferring that a match is unique.
    public bool More { get { return Done(); } }
    int visits, count, scanned;

    bool Done() {
      return Full || visits >= (Skip == 0 ? 256 : 768) || scanned >= 384 ||
        count >= ${maxItems} || elapsed.ElapsedMilliseconds >= 1500;
    }

    bool Visible(AutomationElement element, bool root) {
      if (Read<int>(element, AutomationElement.ProcessIdProperty) != Owner ||
          Read<bool>(element, AutomationElement.IsOffscreenProperty)) return false;
      var value = element.GetCurrentPropertyValue(AutomationElement.NativeWindowHandleProperty, true);
      if (value == AutomationElement.NotSupported || (value is int && (int)value == 0)) return !root;
      var h = new IntPtr((long)(uint)(int)value);
      uint pid;
      if ((h != Window && (root || GetAncestor(h, 2) != Window)) || !IsWindowVisible(h) ||
          GetWindowThreadProcessId(h, out pid) == 0 || pid != Owner) return false;
      var cls = new StringBuilder(256);
      if (GetClassName(h, cls, cls.Capacity) == 0) return false;
      var kind = cls.ToString().ToUpperInvariant();
      return (kind != "EDIT" && !kind.StartsWith("RICHEDIT", StringComparison.Ordinal)) ||
        (GetWindowLong(h, -16) & 32) == 0;
    }

    public void Visit(AutomationElement element, string parent, int depth) {
      if (Done() || depth > ${maxDepth}) return;
      visits++;
      if (!Visible(element, depth == 0)) return;
      var mask = element.GetCurrentPropertyValue(AutomationElement.IsPasswordProperty, true);
      if (mask != AutomationElement.NotSupported && !Object.Equals(mask, false)) return;
      var id = Id(element);
      if (!seen.Add(id)) throw new InvalidOperationException();
      if (depth != 0) {
        var rect = Read<System.Windows.Rect>(element, AutomationElement.BoundingRectangleProperty);
        if (!(rect.Width > 0 && rect.Height > 0 && rect.Left >= Target.Left && rect.Top >= Target.Top &&
              rect.Right <= Target.Left + Target.Width && rect.Bottom <= Target.Top + Target.Height)) return;
        var type = Read<ControlType>(element, AutomationElement.ControlTypeProperty).ProgrammaticName;
        if (!type.StartsWith("ControlType.", StringComparison.Ordinal)) return;
        var role = type.Substring(12);
        bool field = Fields.Contains(role);
        if (!field && !Containers.Contains(role) && !Named.Contains(role)) return;
        if (field && mask == AutomationElement.NotSupported) return;
        var name = "";
        if (Named.Contains(role)) {
          // As in window-watch, Windows button providers can omit IsPassword.
          if (mask == AutomationElement.NotSupported && role != "Button" &&
              role != "CheckBox" && role != "RadioButton") return;
          object pattern;
          if (element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern) ||
              element.TryGetCurrentPattern(TextPattern.Pattern, out pattern)) return;
          name = Read<string>(element, AutomationElement.NameProperty);
          if (name.Length > ${maxName}) return;
        }
        bool enabled = Read<bool>(element, AutomationElement.IsEnabledProperty);
        if (Id(element) != id || !Visible(element, false) ||
            !Object.Equals(mask, element.GetCurrentPropertyValue(AutomationElement.IsPasswordProperty, true)) ||
            rect != Read<System.Windows.Rect>(element, AutomationElement.BoundingRectangleProperty)) return;
        int x = Center(rect.Left - Target.Left, rect.Width, Target.Width);
        int y = Center(rect.Top - Target.Top, rect.Height, Target.Height);
        if (scanned++ >= Skip) {
          string row = String.Join(",", id, parent, role, Encode(name), x, y, enabled ? "1" : "0");
          if (Output.Length + row.Length + 5 > ${treeBytes}) { Full = true; return; }
          Output.Append('|').Append(row);
          count++;
          parent = id;
          if (count >= ${maxItems}) Full = true;
        }
        if (field) return;
      }
      if (depth == ${maxDepth} || Done()) return;
      var walker = TreeWalker.ControlViewWalker;
      for (var child = walker.GetFirstChild(element); child != null; child = walker.GetNextSibling(child)) {
        Visit(child, parent, depth + 1);
        if (Done()) return;
      }
    }

    static int Center(double offset, double size, int length) {
      // Pick a physical pixel inside the half-open rectangle before normalizing.
      return Math.Min(999, (int)Math.Round(Math.Floor(offset + size / 2) * 999 / (length - 1)));
    }
  }

  static string Controls(string command) {
    var args = command.Split(' ');
    if (args.Length > 2) return "error";
    var identity = args[0];
    int offset = args.Length == 2 ? Int32.Parse(args[1], NumberStyles.None) : 0;
    if (offset < 0 || offset >= 384) return "error";
    var h = new IntPtr(unchecked((int)UInt32.Parse(identity.Split(',')[0])));
    var target = Inspect(h, true);
    if (target == null || target.Identity != identity) return "gone";
    var tree = new ControlTree {
      Skip = offset, Window = h, Target = target, Owner = target.Pid, Output = new StringBuilder("tree|" + target.Row)
    };
    try { tree.Visit(AutomationElement.FromHandle(h), "", 0); }
    catch (Exception) { return "none"; }
    if (!SameTarget(h, target)) return "gone";
    return tree.Output.ToString() + (tree.More ? "|+" : "");
  }
`

function runtimeID(text: string) {
  if (!text || text.length > 64 * 12 - 1) return false
  const parts = text.split("/")
  return (
    parts.length <= 64 &&
    parts.every((part) => {
      const n = Number(part)
      return Number.isInteger(n) && n >= -2147483648 && n <= 2147483647 && String(n) === part
    })
  )
}

// Reject the whole tree if its hierarchy, identity, or correspondence to the delivered frame is uncertain.
export function parseTree(line: string, windowRow: string): WindowElement[] | undefined {
  if (line.length + 2 > treeBytes) return
  const [kind, window, ...rows] = line.split("|")
  if (kind !== "tree" || window !== windowRow || !rows.length || rows.length > maxItems) return
  const result: WindowElement[] = []
  const depths = new Map<string, number>()
  for (const row of rows) {
    const parts = row.split(",")
    const [id, parent, role, encoded, x, y, enabled] = parts
    const depth = parent ? (depths.get(parent) ?? maxDepth) + 1 : 1
    if (
      parts.length !== 7 ||
      !runtimeID(id) ||
      depths.has(id) ||
      depth > maxDepth ||
      !roles.has(role) ||
      (encoded && !named.includes(role)) ||
      encoded.length > maxName * 4 ||
      ![x, y].every((value) => /^(0|[1-9]\d{0,2})$/.test(value)) ||
      (enabled !== "0" && enabled !== "1")
    )
      return
    const name = Buffer.from(encoded, "base64").toString("utf8")
    if (name.length > maxName || Buffer.from(name).toString("base64") !== encoded) return
    result.push({ id, ...(parent && { parent }), role, name, x: Number(x), y: Number(y), enabled: enabled === "1" })
    // Treat fields as leaves regardless of their actual depth.
    depths.set(id, fields.includes(role) ? maxDepth : depth)
  }
  return result
}
