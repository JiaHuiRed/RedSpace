// Both independent helpers check the interactive desktop, not merely the
// foreground process. A lock between observation and input must stop the latter.
export const guardSource = String.raw`
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowDisplayAffinity(IntPtr h, out uint affinity);
  [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr obj, int index, StringBuilder value, int size, out int needed);
  [DllImport("wtsapi32.dll")] static extern bool WTSQuerySessionInformation(IntPtr server, int session, int info, out IntPtr ptr, out int size);
  [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr ptr);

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

`
