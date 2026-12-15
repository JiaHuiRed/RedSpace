import { execFile } from "node:child_process"
import { promisify } from "node:util"

// Failure diagnostics for our disposable WinForms fixtures only. Report provider
// types and flags, never labels or edit contents. The production watcher stays strict.
const probe = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
$refs = @('System.dll', [System.Windows.Automation.AutomationElement].Assembly.Location,
          [System.Windows.Automation.ControlType].Assembly.Location,
          [System.Windows.Rect].Assembly.Location)
Add-Type -ReferencedAssemblies $refs -TypeDefinition @'
using System;
using System.Windows.Automation;
using System.Runtime.InteropServices;
public class FixtureEvidence {
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr h, ref Point p);
  [DllImport("user32.dll")] static extern IntPtr ChildWindowFromPointEx(IntPtr h, Point p, uint flags);
  [StructLayout(LayoutKind.Sequential)] struct Point { public int X, Y; }
  static void Describe(AutomationElement element) {
    foreach (var p in new AutomationProperty[] { AutomationElement.NativeWindowHandleProperty,
        AutomationElement.ControlTypeProperty, AutomationElement.ProcessIdProperty,
        AutomationElement.BoundingRectangleProperty, AutomationElement.IsKeyboardFocusableProperty,
        AutomationElement.IsPasswordProperty, AutomationElement.IsEnabledProperty,
        AutomationElement.IsOffscreenProperty, AutomationElement.HasKeyboardFocusProperty,
        TogglePattern.ToggleStateProperty, SelectionItemPattern.IsSelectedProperty,
        AutomationElement.NameProperty, ValuePattern.ValueProperty }) {
      if (p == ValuePattern.ValueProperty) {
        object pattern;
        Console.WriteLine("  ValuePattern supported: " + element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern));
        continue;
      }
      try {
        var v = element.GetCurrentPropertyValue(p, true);
        Console.WriteLine("  " + p.Id + ": " + (v == AutomationElement.NotSupported ? "unsupported" :
          (v is ControlType ? ((ControlType)v).ProgrammaticName : p == AutomationElement.NameProperty ? v.GetType().Name : v)));
      } catch(Exception e) { Console.WriteLine("  " + p.Id + ": " + e.GetType().Name); }
    }
  }
  public static void Check(uint id, uint owner, int x, int y) {
    uint pid;
    SetThreadDpiAwarenessContext(new IntPtr(-4));
    var h = new IntPtr((long)id);
    if (GetWindowThreadProcessId(h, out pid) == 0 || pid != owner) return;
    var root = AutomationElement.FromHandle(h);
    var rect = root.Current.BoundingRectangle;
    var point = new Point { X = (int)rect.Left + x, Y = (int)rect.Top + y };
    Console.WriteLine("Target point: " + point.X + "," + point.Y);
    ScreenToClient(h, ref point);
    Console.WriteLine("Child HWND: " + ChildWindowFromPointEx(h,point,7));
    var w = TreeWalker.ControlViewWalker;
    Describe(root);
    for (var e = w.GetFirstChild(root); e != null; e = w.GetNextSibling(e)) {
      if (e.Current.ProcessId != owner) continue;
      Describe(e);
      Console.WriteLine("  Nested: " + (w.GetFirstChild(e) != null));
    }
  }
}
'@
[FixtureEvidence]::Check([uint32]$env:FIXTURE_ID,[uint32]$env:FIXTURE_PID,[int]$env:FIXTURE_X,[int]$env:FIXTURE_Y)
`
export async function fixtureEvidence(exe: string, pid: number | undefined, id: string, x: number, y: number) {
  if (!pid) return
  const { stdout } = await promisify(execFile)(
    exe,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Mta", "-Command", probe],
    {
      windowsHide: true,
      timeout: 6000,
      env: { ...process.env, FIXTURE_ID: id, FIXTURE_PID: String(pid), FIXTURE_X: String(x), FIXTURE_Y: String(y) },
    },
  )
  console.error(stdout)
}
