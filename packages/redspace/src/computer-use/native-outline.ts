// The helper owns the outline, never the other application's window. Anchor
// immediately above the target in Z order, rather than above other apps.
// A transparent, nonactivating ring must not see a pointer or keyboard event.
export const outlineSource = String.raw`
  sealed class Outline : System.Windows.Forms.Form {
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint flag);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int height, uint flags);
    readonly IntPtr target;
    readonly string identity;
    Rectangle previous;
    const int Topmost = 8;
    const uint NoActivate = 16, ShowOnly = 64, HideOnly = 128;
    Outline(IntPtr h, string id) {
      target = h;
      identity = id;
      FormBorderStyle = System.Windows.Forms.FormBorderStyle.None;
      ShowInTaskbar = false;
      AutoScaleMode = System.Windows.Forms.AutoScaleMode.None;
      BackColor = Color.FromArgb(52, 192, 164);
      Opacity = .94;
    }
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override System.Windows.Forms.CreateParams CreateParams {
      get {
        var p = base.CreateParams;
        // WS_EX_NOACTIVATE | TOOLWINDOW | TRANSPARENT | LAYERED
        p.ExStyle |= 0x080800a0;
        return p;
      }
    }
    protected override void WndProc(ref System.Windows.Forms.Message m) {
      if (m.Msg == 0x84) { m.Result = new IntPtr(-1); return; } // HTTRANSPARENT
      base.WndProc(ref m);
    }
    bool Follow() {
      var item = Inspect(target, true);
      if (item == null || item.Identity != identity || !Unlocked()) return false;
      Rect bounds;
      if ((GetWindowLong(target, -20) & Topmost) != 0 ||
          DwmGetWindowAttribute(target, 9, out bounds, 16) != 0) return false;
      var rect = Rectangle.FromLTRB(bounds.Left, bounds.Top, bounds.Right, bounds.Bottom);
      if (rect.Width < 12 || rect.Height < 12 || rect.Width > item.Width || rect.Height > item.Height) return false;
      var before = GetWindow(target, 3); // GW_HWNDPREV
      if (before == Handle && previous == rect) return true;
      if (before == Handle) before = GetWindow(Handle, 3);
      if (before != IntPtr.Zero && (GetWindowLong(before, -20) & Topmost) != 0) before = IntPtr.Zero;
      if (rect.Size != previous.Size) {
        var edge = new Region(new Rectangle(0, 0, rect.Width, rect.Height));
        int line = Math.Min(5, Math.Max(2, (int)GetDpiForWindow(target) / 48));
        edge.Exclude(new Rectangle(line, line, rect.Width - 2 * line, rect.Height - 2 * line));
        Region = edge;
      }
      previous = rect;
      return SetWindowPos(Handle, before, rect.X, rect.Y, rect.Width, rect.Height, NoActivate | ShowOnly | 512);
    }
    void RefreshPosition() {
      try { if (Follow()) return; } catch { }
      if (previous.IsEmpty) return;
      SetWindowPos(Handle, IntPtr.Zero, 0, 0, 0, 0, NoActivate | HideOnly | 7);
      previous = Rectangle.Empty;
    }
    static bool started;
    public static string Mark(string request) {
      if (started) return "error";
      var fields = request.Split(' ');
      if (fields.Length > 2) return "error";
      string identity = fields[0];
      var target = new IntPtr(unchecked((int)UInt32.Parse(identity.Split(',')[0])));
      var item = Inspect(target, true);
      if (item == null || item.Identity != identity) return "gone";
      // The picker may still display the previous document in a reused
      // application window. Reject it before the first preview or observation.
      if (fields.Length == 2 && item.Bounds.Split(',')[6] != fields[1]) return "gone";
      started = true;
      // This thread is tied to the capture host. Pausing or ending a grant
      // tears the host down, including when a UIA call is blocked.
      var worker = new System.Threading.Thread(delegate() {
        try {
          if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero) return;
          using (var frame = new Outline(target, identity))
          using (var timer = new System.Windows.Forms.Timer()) {
            timer.Interval = 160;
            timer.Tick += delegate { frame.RefreshPosition(); };
            frame.RefreshPosition();
            timer.Start();
            System.Windows.Forms.Application.Run();
          }
        } catch { /* The local preview and tray indicator remain available. */ }
      });
      worker.IsBackground = true;
      worker.SetApartmentState(System.Threading.ApartmentState.STA);
      worker.Start();
      return "selected";
    }
  }
`
