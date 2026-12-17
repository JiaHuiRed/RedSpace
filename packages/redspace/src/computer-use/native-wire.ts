import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { win32 } from "node:path"

// The two channels are intentionally independent: a slow UIA provider or capture
// must not starve user-intervention monitoring. Both accept the same small JSONL
// grammar. IDs are monotonic and single-flight; only "send" is two-phase.
type Role = "capture" | "watch"
const invalid = "Windows 驱动返回了无效数据。"
const stopped = "Windows 驱动已关闭。"
export const cleanupFailed = "驱动未确认清理，已关闭连接。请重新授权并观察，勿重放上次操作。"
export const dispatchUnknown = "输入可能已送达，结果未知。请核对窗口，勿重复执行。"

// Keep CreateProcess well below the Windows command-line limit. The first line
// can only be the compiled-in C# source: bind its digest before Add-Type. No
// window content, model text or subsequent frame is ever evaluated as a script.
export function nativeHost(script: string) {
  const root = process.env.SystemRoot ?? ""
  if (!/^[a-z]:[\\/]/i.test(root) || process.platform !== "win32" || process.arch !== "x64")
    throw new Error("电脑操作需要 Windows 10/11 x64。")
  const cwd = win32.join(root, "System32")
  const exe = win32.join(cwd, "WindowsPowerShell", "v1.0", "powershell.exe")
  const match = /@'\r?\n([\s\S]+?)\r?\n'@/.exec(script)
  if (!match) throw new Error(invalid)
  const code = Buffer.from(match[1])
  const hash = createHash("sha256").update(code).digest("base64")
  const loader = `
$bytes = [Convert]::FromBase64String([Console]::ReadLine())
if ([Convert]::ToBase64String([Security.Cryptography.SHA256]::Create().ComputeHash($bytes)) -cne '${hash}') { exit 1 }
$nativeSource = [Text.Encoding]::UTF8.GetString($bytes)
`
  const command = "$ErrorActionPreference = 'Stop'\n" + loader + script.replace(match[0], () => "$nativeSource")
  const child = spawn(exe, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Mta", "-Command", command], {
    cwd,
    windowsHide: true,
    stdio: "pipe",
  })
  child.stdin.write(code.toString("base64") + "\n")
  return child
}

export const wireSource = String.raw`
static class Wire {
  static int id;
  public static bool Hello(string role) {
    var request = Console.ReadLine();
    var prefix = "{\"type\":\"hello\",\"protocol\":1,\"role\":\"" + role + "\",\"nonce\":\"";
    if (request == null || request.Length != prefix.Length + 38 || !request.StartsWith(prefix, StringComparison.Ordinal)
        || !request.EndsWith("\"}", StringComparison.Ordinal)) return false;
    Guid nonce;
    if (!Guid.TryParseExact(request.Substring(prefix.Length, 36), "D", out nonce)) return false;
    Write(request.Replace("\"hello\"", "\"ready\""));
    return true;
  }

  static void Write(string line) {
    Console.WriteLine(line);
    Console.Out.Flush();
  }
  static string Control(string kind) {
    return "{\"type\":\"" + kind + "\",\"id\":" + id + "}";
  }

  // The payload alphabet includes only static verbs, decimal numbers and
  // encoded data. Canonical JSON excludes duplicate keys and escaped commands.
  public static string ReadCommand(bool input) {
    var line = Console.ReadLine();
    if (line == null || line.Length > 65536 || line == "{\"type\":\"close\"}") return null;
    if (line == Control("cancel")) { Write(Control("cancelled")); return null; }
    var header = "{\"id\":" + checked(++id) + ",\"method\":\"";
    if (!line.StartsWith(header, StringComparison.Ordinal) || !line.EndsWith("\"}", StringComparison.Ordinal)) return null;
    var command = line.Substring(header.Length, line.Length - header.Length - 2);
    if (command.Length == 0 || !System.Text.RegularExpressions.Regex.IsMatch(command, @"\A[A-Za-z0-9 +/=,|.\-]+\z")) return null;
    if (command.StartsWith("send ", StringComparison.Ordinal)) {
      if (!input) return null;
      Write(Control("prepare"));
      line = Console.ReadLine();
      if (line == Control("cancel")) { Write(Control("cancelled")); return null; }
      if (line != Control("dispatch")) return null;
    }
    return command;
  }
  public static void Reply(string result) {
    switch (result) {
      case "failed": case "blocked": case "busy": case "gone": case "locked": case "error":
      case "rejected": case "unsupported": case "empty": case "unknown":
        Write("{\"id\":" + id + ",\"error\":\"" + result + "\"}");
        return;
      default:
        Write("{\"id\":" + id + ",\"result\":\"" + result + "\"}");
        return;
    }
  }
}
`

type Pending = PromiseWithResolvers<string> & {
  limit: number
  id: number
  send: boolean
  dispatched: boolean
  prepare?: () => void
  cancel?: Error
  timer?: ReturnType<typeof setTimeout>
}

/** A single authenticated, single-flight channel. Never retry a mutation. */
export function nativePipe(
  child: ChildProcessWithoutNullStreams,
  role: Role,
  lost: (error: Error) => void,
  failure: string,
) {
  const hello = { type: "hello", protocol: 1, role, nonce: randomUUID() }
  let sequence = 0
  let closed = false
  let waiting: Pending | undefined
  let size = 0
  const chunks: Buffer[] = []

  function terminate(error: Error, notify = false) {
    if (closed) return
    closed = true
    const active = waiting
    waiting = undefined
    clearTimeout(active?.timer)
    child.stdin.destroy()
    child.kill()
    chunks.length = 0
    if (active?.dispatched) error = new Error(error.message + " " + dispatchUnknown)
    active?.reject(error)
    if (notify) lost(error)
  }
  function fail() {
    terminate(new Error(waiting?.cancel ? cleanupFailed : failure), !waiting?.cancel)
  }
  function cancel(error: Error) {
    const active = waiting
    if (!active || !active.id) return terminate(error)
    if (active.cancel) return
    active.cancel = error
    clearTimeout(active.timer)
    // ReadCommand is synchronous. During an actual write it cannot see a
    // cancel frame; cut the child off now instead of granting more time to type.
    if (active.dispatched) return terminate(new Error(cleanupFailed))
    // Abort is a barrier: never write a dispatch after this point. An
    // unresponsive provider is isolated by killing this child after grace.
    child.stdin.write(JSON.stringify({ type: "cancel", id: active.id }) + "\n")
    active.timer = setTimeout(() => terminate(new Error(cleanupFailed)), 350)
  }
  function receive(chunk: Buffer): void {
    if (closed) return
    const active = waiting
    const end = chunk.indexOf(10)
    size += chunk.length
    if (!active || size > active.limit + (active.cancel ? 80 : 0)) return terminate(new Error(invalid), true)
    if (end >= 0 && end !== chunk.length - 1) {
      // A late response can share the last read with the cancellation ack.
      // Neither the response nor any frame after the ack can complete a tool.
      if (!active.cancel) return terminate(new Error(invalid), true)
      const rest = chunk.subarray(end + 1)
      size = 0
      chunks.length = 0
      if (rest.length > 80 || (rest.indexOf(10) >= 0 && rest.indexOf(10) !== rest.length - 1))
        return terminate(new Error(cleanupFailed))
      return receive(rest)
    }
    chunks.push(chunk)
    if (end < 0) return
    const line = Buffer.concat(chunks)
      .toString("latin1")
      .replace(/\r?\n$/, "")
    size = 0
    chunks.length = 0
    const { id } = active
    if (active.cancel) {
      if (line === JSON.stringify({ type: "cancelled", id })) terminate(active.cancel)
      return
    }
    if (!id) {
      if (line !== JSON.stringify({ ...hello, type: "ready" })) return terminate(new Error(failure), true)
    } else if (active.send && !active.dispatched && line === JSON.stringify({ type: "prepare", id })) {
      try {
        active.prepare?.()
      } catch {
        return cancel(new Error("操作提交前授权已失效，未派发。"))
      }
      if (closed || active.cancel || waiting !== active) return
      active.dispatched = true
      child.stdin.write(JSON.stringify({ type: "dispatch", id }) + "\n")
      return
    } else if (active.send && !active.dispatched) {
      return terminate(new Error(failure), true)
    }
    const prefix = '{"id":' + id + ',"result":"'
    const error = '{"id":' + id + ',"error":"'
    const isError = line.startsWith(error)
    const result = id ? line.slice(isError ? error.length : prefix.length, -2) : "ready"
    if (
      id &&
      ((!isError && !line.startsWith(prefix)) ||
        !line.endsWith('"}') ||
        !result ||
        /[^A-Za-z0-9 +/=,|.\-]/.test(result))
    )
      return terminate(new Error(invalid), true)
    if (isError !== /^(failed|blocked|busy|gone|locked|error|rejected|unsupported|empty|unknown)$/.test(result))
      return terminate(new Error(invalid), true)
    waiting = undefined
    clearTimeout(active.timer)
    active.resolve(result)
  }
  child.on("error", fail)
  child.on("exit", fail)
  child.stdin.on("error", fail)
  child.stdout.on("error", fail)
  child.stderr.on("error", fail)
  child.stdout.on("data", receive)
  child.stderr.resume()

  function request(
    command: string | undefined,
    timeout: number,
    limit = 8192,
    message = failure,
    prepare?: () => void,
  ) {
    if (closed || waiting) throw new Error(closed ? stopped : "驱动正在处理上一条请求。")
    if (command !== undefined && (!command || command.length > 64000 || /[^A-Za-z0-9 +/=,|.\-]/.test(command)))
      throw new Error(invalid)
    const id = command === undefined ? 0 : ++sequence
    waiting = {
      ...Promise.withResolvers<string>(),
      id,
      limit,
      send: !!command?.startsWith("send "),
      dispatched: false,
      prepare,
    }
    waiting.timer = setTimeout(() => cancel(new Error(message)), timeout)
    child.stdin.write(JSON.stringify(id ? { id, method: command } : hello) + "\n")
    return waiting.promise
  }
  return { request, cancel, terminate }
}
