import { platform, release } from "os"
import { lazy } from "../../../../util/lazy.js"
import { tmpdir } from "os"
import path from "path"
import fs from "fs/promises"
import { Effect } from "effect"
import { ChildProcess } from "effect/process"
import { AppProcess } from "@redcode-ai/core/process"
import * as Filesystem from "../../../../util/filesystem"
import * as Process from "../../../../util/process"

const writeWithStdin = (cmd: string[], text: string): Promise<void> =>
  Effect.runPromise(
    AppProcess.Service.use((svc) => svc.run(ChildProcess.make(cmd[0]!, cmd.slice(1)), { stdin: text })).pipe(
      Effect.provide(AppProcess.defaultLayer),
      Effect.catch(() => Effect.void),
      Effect.asVoid,
    ),
  ).catch(() => undefined)

// Lazy load which and clipboardy to avoid expensive execa/which/isexe chain at startup
const getWhich = lazy(async () => {
  const { which } = await import("../../../../util/which")
  return which
})

const getClipboardy = lazy(async () => {
  const { default: clipboardy } = await import("clipboardy")
  return clipboardy
})

/**
 * Writes text to clipboard via OSC 52 escape sequence.
 * This allows clipboard operations to work over SSH by having
 * the terminal emulator handle the clipboard locally.
 */
function writeOsc52(text: string): void {
  if (!process.stdout.isTTY) return
  const base64 = Buffer.from(text).toString("base64")
  const osc52 = `\x1b]52;c;${base64}\x07`
  const passthrough = process.env["TMUX"] || process.env["STY"]
  const sequence = passthrough ? `\x1bPtmux;\x1b${osc52}\x1b\\` : osc52
  process.stdout.write(sequence)
}

const MAX_CLIPBOARD_IMAGE_BYTES = 1024 * 1024 * 1024

// PNG signature + IHDR; pixel cap matches the WSL helper (512 MiB even for 16-bit RGBA).
export function isValidClipboardPng(buf: Buffer): boolean {
  if (buf.length < 24) return false
  if (buf.subarray(0, 16).toString("hex") !== "89504e470d0a1a0a0000000d49484452") return false
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  return width > 0 && height > 0 && width * height <= (512 * 1024 * 1024) / 8
}

// WSL 未必导入 Windows PATH：先试 PATH 上的 PowerShell，失败再按 wslpath 解析的
// Windows 安装路径补位（与上游 codex 的 WSL 剪贴板候选同口径）。
async function powerShellCandidates(wsl: boolean): Promise<string[]> {
  if (!wsl) return ["powershell.exe", "pwsh"]
  const onPath = ["powershell.exe", "pwsh", "powershell", "pwsh.exe"]
  const resolved = await Process.text(["wslpath", "-u", "C:\\"], { nothrow: true })
  let root = resolved.code === 0 ? resolved.text.trim().replace(/\/+$/, "") : ""
  if (!root.startsWith("/")) {
    root = await fs
      .stat("/mnt/c")
      .then((stat) => (stat.isDirectory() ? "/mnt/c" : ""))
      .catch(() => "")
  }
  if (!root) return onPath
  return [
    ...onPath,
    `${root}/Windows/System32/WindowsPowerShell/v1.0/powershell.exe`,
    `${root}/Program Files/PowerShell/7/pwsh.exe`,
  ]
}

// 脚本以 exit 0 + 空输出表示「跑通了但剪贴板没有内容」；非零才换下一个候选。
async function runPowerShell(candidates: string[], script: string, wsl: boolean) {
  for (const exe of candidates) {
    const result = await Process.run([exe, "-NonInteractive", "-NoProfile", "-Command", script], {
      nothrow: true,
      cwd: wsl ? "/" : undefined,
      maxOutputBytes: MAX_CLIPBOARD_IMAGE_BYTES,
    })
    if (result.code === 0) return result
  }
  return undefined
}

// 上游 codex 的 WSL 剪贴板脚本：优先 GetImage() 位图；重定向剪贴板可能只给
// image/png 或 PNG 原始字节，按序尝试并在解码前做大小/头部/像素数限制。
const WSL_IMAGE_SCRIPT = `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$img = [System.Windows.Forms.Clipboard]::GetImage()
$source = $null
$png = $null
try {
    if ($null -eq $img) {
        Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;

public static class ClipboardPng
{
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern uint RegisterClipboardFormat(string name);
    [DllImport("user32.dll")] static extern bool OpenClipboard(IntPtr owner);
    [DllImport("user32.dll")] static extern bool CloseClipboard();
    [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint format);
    [DllImport("kernel32.dll")] static extern UIntPtr GlobalSize(IntPtr handle);
    [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr handle);
    [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr handle);

    public static MemoryStream Read(string name)
    {
        uint format = RegisterClipboardFormat(name);
        if (format == 0 || !OpenClipboard(IntPtr.Zero)) return null;
        try {
            IntPtr handle = GetClipboardData(format);
            if (handle == IntPtr.Zero) return null;
            IntPtr data = GlobalLock(handle);
            if (data == IntPtr.Zero) return null;
            try {
                return Copy(data, GlobalSize(handle).ToUInt64());
            } finally {
                GlobalUnlock(handle);
            }
        } finally {
            CloseClipboard();
        }
    }

    public static MemoryStream Copy(IntPtr data, ulong length)
    {
        if (length < 33 || length > 1024UL * 1024 * 1024) return null;
        byte[] bytes = new byte[(int)length];
        Marshal.Copy(data, bytes, 0, bytes.Length);
        if (BitConverter.ToString(bytes, 0, 16) != "89-50-4E-47-0D-0A-1A-0A-00-00-00-0D-49-48-44-52")
            return null;
        int width = System.Net.IPAddress.NetworkToHostOrder(BitConverter.ToInt32(bytes, 16));
        int height = System.Net.IPAddress.NetworkToHostOrder(BitConverter.ToInt32(bytes, 20));
        if (width <= 0 || height <= 0 || (long)width * height > 512L * 1024 * 1024 / 8)
            return null;
        return new MemoryStream(bytes, false);
    }
}
'@
        foreach ($format in 'image/png', 'PNG') {
            $source = [ClipboardPng]::Read($format)
            if ($null -eq $source) { continue }
            try {
                $img = [System.Drawing.Image]::FromStream($source, $false, $true)
                if ($img.RawFormat.Guid -eq [System.Drawing.Imaging.ImageFormat]::Png.Guid) { break }
            } catch {
            }
            if ($null -ne $img) { $img.Dispose(); $img = $null }
            $source.Dispose()
            $source = $null
        }
        if ($null -eq $img) { exit 0 }
    }
    $png = [System.IO.MemoryStream]::new()
    $img.Save($png, [System.Drawing.Imaging.ImageFormat]::Png)
    if ($png.Length -gt 1GB) { exit 0 }
    $png.WriteTo([Console]::OpenStandardOutput())
} finally {
    if ($null -ne $png) { $png.Dispose() }
    if ($null -ne $img) { $img.Dispose() }
    if ($null -ne $source) { $source.Dispose() }
}`

const WINDOWS_TEXT_SCRIPT = "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard"

export interface Content {
  data: string
  mime: string
}

// Checks clipboard for images first, then falls back to text.
//
// On Windows prompt/ can call this from multiple paste signals because
// terminals surface image paste differently:
//   1. A forwarded Ctrl+V keypress
//   2. An empty bracketed-paste hint for image-only clipboard in Windows
//      Terminal <1.25
//   3. A kitty Ctrl+V key-release fallback for Windows Terminal 1.25+
export async function read(): Promise<Content | undefined> {
  const os = platform()

  if (os === "darwin") {
    const tmpfile = path.join(tmpdir(), "redcode-clipboard.png")
    try {
      await Process.run(
        [
          "osascript",
          "-e",
          'set imageData to the clipboard as "PNGf"',
          "-e",
          `set fileRef to open for access POSIX file "${tmpfile}" with write permission`,
          "-e",
          "set eof fileRef to 0",
          "-e",
          "write imageData to fileRef",
          "-e",
          "close access fileRef",
        ],
        { nothrow: true },
      )
      const buffer = await Filesystem.readBytes(tmpfile)
      return { data: buffer.toString("base64"), mime: "image/png" }
    } catch {
    } finally {
      await fs.rm(tmpfile, { force: true }).catch(() => {})
    }
  }

  // Windows/WSL: probe clipboard for images via PowerShell.
  // Bracketed paste can't carry image data so we read it directly.
  const wsl =
    release().toLowerCase().includes("wsl") || Boolean(process.env["WSL_DISTRO_NAME"] || process.env["WSL_INTEROP"])
  if (os === "win32" || wsl) {
    const candidates = await powerShellCandidates(wsl)
    const image = await runPowerShell(candidates, WSL_IMAGE_SCRIPT, wsl)
    if (image?.stdout.byteLength && !image.stdoutTruncated && isValidClipboardPng(image.stdout)) {
      return { data: image.stdout.toString("base64"), mime: "image/png" }
    }

    const text = await runPowerShell(candidates, WINDOWS_TEXT_SCRIPT, wsl)
    const value = text?.stdout.toString().trim()
    if (value) {
      return { data: value, mime: "text/plain" }
    }
  }

  if (os === "linux") {
    const wayland = await Process.run(["wl-paste", "-t", "image/png"], { nothrow: true })
    if (wayland.stdout.byteLength > 0) {
      return { data: Buffer.from(wayland.stdout).toString("base64"), mime: "image/png" }
    }
    const x11 = await Process.run(["xclip", "-selection", "clipboard", "-t", "image/png", "-o"], {
      nothrow: true,
    })
    if (x11.stdout.byteLength > 0) {
      return { data: Buffer.from(x11.stdout).toString("base64"), mime: "image/png" }
    }
  }

  const clipboardy = await getClipboardy()
  const text = await clipboardy.read().catch(() => {})
  if (text) {
    return { data: text, mime: "text/plain" }
  }
}

const getCopyMethod = lazy(async () => {
  const os = platform()
  const which = await getWhich()

  if (os === "darwin" && which("osascript")) {
    console.log("clipboard: using osascript")
    return async (text: string) => {
      const escaped = text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
      await Process.run(["osascript", "-e", `set the clipboard to "${escaped}"`], { nothrow: true })
    }
  }

  if (os === "linux") {
    if (process.env["WAYLAND_DISPLAY"] && which("wl-copy")) {
      console.log("clipboard: using wl-copy")
      return (text: string) => writeWithStdin(["wl-copy"], text)
    }
    if (which("xclip")) {
      console.log("clipboard: using xclip")
      return (text: string) => writeWithStdin(["xclip", "-selection", "clipboard"], text)
    }
    if (which("xsel")) {
      console.log("clipboard: using xsel")
      return (text: string) => writeWithStdin(["xsel", "--clipboard", "--input"], text)
    }
  }

  if (os === "win32") {
    console.log("clipboard: using powershell")
    return (text: string) =>
      // Pipe via stdin to avoid PowerShell string interpolation ($env:FOO, $(), etc.)
      writeWithStdin(
        [
          "powershell.exe",
          "-NonInteractive",
          "-NoProfile",
          "-Command",
          "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())",
        ],
        text,
      )
  }

  console.log("clipboard: no native support")
  return async (text: string) => {
    const clipboardy = await getClipboardy()
    await clipboardy.write(text).catch(() => {})
  }
})

export async function copy(text: string): Promise<void> {
  writeOsc52(text)
  const method = await getCopyMethod()
  await method(text)
}

export * as Clipboard from "./clipboard"
