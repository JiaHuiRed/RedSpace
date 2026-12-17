// Windows PowerShell ships a .NET Framework WinRT projection. Resolve it late:
// server images without a graphics stack can still use protected PrintWindow.
// There is deliberately no monitor, desktop DC or screen-copy route.
export const graphicsCaptureSource = String.raw`
  [ComImport, Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IGraphicsCaptureItemInterop {
    [PreserveSig] int CreateForWindow(IntPtr window, ref Guid iid, out IntPtr result);
  }
  [DllImport("d3d11.dll", ExactSpelling=true)]
  static extern int D3D11CreateDevice(IntPtr adapter, int driver, IntPtr software, uint flags, IntPtr featureLevels,
    uint count, uint version, out IntPtr device, out uint level, out IntPtr context);
  [DllImport("d3d11.dll", ExactSpelling=true)]
  static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgi, out IntPtr device);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, uint attribute, out Rect value, int size);

  sealed class WindowPixels {
    static Type WinRT(string name) {
      return Type.GetType(name + ", " + name.Substring(0, name.LastIndexOf('.')) + ", ContentType=WindowsRuntime", true);
    }
    readonly Type sessionType = WinRT("Windows.Graphics.Capture.GraphicsCaptureSession");
    readonly Type itemType = WinRT("Windows.Graphics.Capture.GraphicsCaptureItem");
    readonly Type poolType = WinRT("Windows.Graphics.Capture.Direct3D11CaptureFramePool");
    readonly Type frameType = WinRT("Windows.Graphics.Capture.Direct3D11CaptureFrame");
    readonly Type bitmapType = WinRT("Windows.Graphics.Imaging.SoftwareBitmap");
    readonly Type formatType = WinRT("Windows.Graphics.DirectX.DirectXPixelFormat");
    readonly Type surfaceType = WinRT("Windows.Graphics.DirectX.Direct3D11.IDirect3DSurface");
    readonly object device;
    readonly IGraphicsCaptureItemInterop factory;
    readonly System.Reflection.MethodInfo asTask, asBuffer;

    public WindowPixels() {
      if (!(bool)sessionType.GetMethod("IsSupported").Invoke(null, null)) throw new NotSupportedException();
      var extensions = System.Reflection.Assembly.Load("System.Runtime.WindowsRuntime, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089");
      asBuffer = extensions.GetType("System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeBufferExtensions", true)
        .GetMethod("AsBuffer", new [] {typeof(byte[])});
      foreach (var method in extensions.GetType("System.WindowsRuntimeSystemExtensions", true).GetMethods()) {
        var parameters = method.GetParameters();
        if (method.Name == "AsTask" && method.IsGenericMethodDefinition && method.GetGenericArguments().Length == 1 &&
            parameters.Length == 1 && parameters[0].ParameterType.Name == "IAsyncOperation\u00601") {
          asTask = method.MakeGenericMethod(bitmapType);
          break;
        }
      }
      if (asTask == null || asBuffer == null || poolType.GetMethod("CreateFreeThreaded") == null ||
          bitmapType.GetMethod("CreateCopyFromSurfaceAsync", new [] {surfaceType}) == null) throw new NotSupportedException();
      factory = (IGraphicsCaptureItemInterop)System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeMarshal.GetActivationFactory(itemType);
      if (factory == null) throw new NotSupportedException();
      IntPtr d3d = IntPtr.Zero, context = IntPtr.Zero, dxgi = IntPtr.Zero, winrt = IntPtr.Zero;
      try {
        uint level;
        Marshal.ThrowExceptionForHR(D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 32, IntPtr.Zero, 0, 7, out d3d, out level, out context));
        var iid = new Guid("54EC77FA-1377-44E6-8C32-88FD5F44C84C");
        Marshal.ThrowExceptionForHR(Marshal.QueryInterface(d3d, ref iid, out dxgi));
        Marshal.ThrowExceptionForHR(CreateDirect3D11DeviceFromDXGIDevice(dxgi, out winrt));
        device = Marshal.GetObjectForIUnknown(winrt);
      } finally {
        if (winrt != IntPtr.Zero) Marshal.Release(winrt);
        if (dxgi != IntPtr.Zero) Marshal.Release(dxgi);
        if (context != IntPtr.Zero) Marshal.Release(context);
        if (d3d != IntPtr.Zero) Marshal.Release(d3d);
      }
    }

    static Size SizeOf(object value) {
      var type = value.GetType();
      return new Size((int)type.GetField("Width").GetValue(value), (int)type.GetField("Height").GetValue(value));
    }

    static void Close(object value) {
      var disposable = value as IDisposable;
      if (disposable != null) disposable.Dispose();
    }

    public bool Read(IntPtr hwnd, Target target, Bitmap destination) {
      var iid = new Guid("79C3F95B-31F7-4EC2-A464-632EF5D30760");
      IntPtr ptr;
      Marshal.ThrowExceptionForHR(factory.CreateForWindow(hwnd, ref iid, out ptr));
      object item;
      try { item = Marshal.GetObjectForIUnknown(ptr); } finally { Marshal.Release(ptr); }
      object pool = null, session = null, frame = null, bitmap = null;
      try {
        var size = itemType.GetProperty("Size").GetValue(item, null);
        var pixels = SizeOf(size);
        var origin = new System.Drawing.Point(0, 0);
        // DWM can omit invisible resize borders. Reconstruct the physical HWND
        // canvas; never stretch a cropped surface to fit input coordinates.
        if (pixels != destination.Size) {
          Rect bounds;
          if (DwmGetWindowAttribute(hwnd, 9, out bounds, 16) != 0 || bounds.Right - bounds.Left != pixels.Width ||
              bounds.Bottom - bounds.Top != pixels.Height) return false;
          origin = new System.Drawing.Point(bounds.Left - target.Left, bounds.Top - target.Top);
          if (origin.X < 0 || origin.Y < 0 || origin.X + pixels.Width > destination.Width ||
              origin.Y + pixels.Height > destination.Height) return false;
        }
        if (pixels.Width < 2 || pixels.Height < 2) return false;
        pool = poolType.GetMethod("CreateFreeThreaded").Invoke(null, new object[] {device, Enum.ToObject(formatType, 87), 1, size});
        session = poolType.GetMethod("CreateCaptureSession").Invoke(pool, new [] {item});
        var cursor = sessionType.GetProperty("IsCursorCaptureEnabled");
        if (cursor != null) cursor.SetValue(session, false, null);
        // Keep the system capture border. Never request borderless access.
        if (!Unlocked() || !SameTarget(hwnd, target)) return false;
        sessionType.GetMethod("StartCapture").Invoke(session, null);
        var next = poolType.GetMethod("TryGetNextFrame");
        var elapsed = Stopwatch.StartNew();
        do {
          frame = next.Invoke(pool, null);
          if (frame != null) break;
          System.Threading.Thread.Sleep(8);
        } while (elapsed.ElapsedMilliseconds < 800);
        if (frame == null || SizeOf(frameType.GetProperty("ContentSize").GetValue(frame, null)) != pixels) return false;
        var surface = frameType.GetProperty("Surface").GetValue(frame, null);
        var copy = bitmapType.GetMethod("CreateCopyFromSurfaceAsync", new [] {surfaceType}).Invoke(null, new [] {surface});
        var task = (System.Threading.Tasks.Task)asTask.Invoke(null, new [] {copy});
        if (!task.Wait(800)) return false;
        bitmap = task.GetType().GetProperty("Result").GetValue(task, null);
        var bytes = new byte[checked(pixels.Width * pixels.Height * 4)];
        var buffer = asBuffer.Invoke(null, new object[] {bytes});
        bitmapType.GetMethod("CopyToBuffer").Invoke(bitmap, new [] {buffer});
        var area = new Rectangle(origin, pixels);
        var data = destination.LockBits(area, ImageLockMode.WriteOnly, PixelFormat.Format32bppRgb);
        try {
          int stride = pixels.Width * 4;
          for (int y = 0; y < pixels.Height; y++) Marshal.Copy(bytes, y * stride, IntPtr.Add(data.Scan0, y * data.Stride), stride);
        } finally { destination.UnlockBits(data); }
        return true;
      } finally {
        Close(bitmap);
        Close(frame);
        Close(session);
        Close(pool);
      }
    }
  }

  static WindowPixels graphics;
  static bool probed;
  static bool MissingGraphicsStack(Exception error) {
    // Permit fallback only for a known missing component or unsupported
    // graphics adapter. Never interpret permission/policy errors as absence.
    if (error is NotSupportedException || error is TypeLoadException || error is FileNotFoundException ||
        error is MissingMethodException || error is DllNotFoundException || error is EntryPointNotFoundException) return true;
    switch (unchecked((uint)error.HResult)) {
      case 0x80004002: // E_NOINTERFACE
      case 0x80040154: // REGDB_E_CLASSNOTREG
      case 0x887A0002: // DXGI_ERROR_NOT_FOUND
      case 0x887A0004: // DXGI_ERROR_UNSUPPORTED
        return true;
      default: return false;
    }
  }
  static bool CaptureWindow(IntPtr hwnd, Target target, Bitmap raw) {
    if (!probed) {
      try { graphics = new WindowPixels(); }
      catch (Exception ex) {
        var cause = ex.GetBaseException();
        if (cause is UnauthorizedAccessException || cause is System.Security.SecurityException) throw new UnauthorizedAccessException();
        if (!MissingGraphicsStack(cause)) throw;
        graphics = null;
      }
      probed = true;
    }
    if (graphics != null) return graphics.Read(hwnd, target, raw);
    const uint PW_RENDERFULLCONTENT = 2;
    using (var canvas = Graphics.FromImage(raw)) {
      canvas.Clear(Color.Black);
      IntPtr dc = canvas.GetHdc();
      try { return PrintWindow(hwnd, dc, PW_RENDERFULLCONTENT); }
      finally { canvas.ReleaseHdc(dc); }
    }
  }
`
