import { randomUUID } from "node:crypto"
import { spawn, spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { win32 } from "node:path"
import * as Log from "./util/log"

const log = Log.create({ service: "windows-shell" })

const marker = "REDCODE_SHELL_ID"

export type Identity = { file: string; id: string; since: number }

// Git for Windows has both a bin/bash.exe launcher and usr/bin/bash.exe. A bare
// executable name or System32/bash.exe (WSL) must never trigger an MSYS scan.
export function isMsys(file: string, exists: (path: string) => boolean = existsSync) {
  if (!/^[a-z]:[\\/]/i.test(file) || !/^(?:ba)?sh\.exe$/i.test(win32.basename(file))) return false
  const dir = win32.dirname(win32.normalize(file))
  if (/\\(?:system32|sysnative|syswow64)(?:\\|$)/i.test(dir)) return false
  return exists(win32.join(dir, "msys-2.0.dll")) || exists(win32.join(dir, "../usr/bin/msys-2.0.dll"))
}

export function identify(file: string | boolean | undefined): Identity | undefined {
  if (process.platform === "win32" && typeof file === "string" && isMsys(file))
    return { file, id: randomUUID(), since: Date.now() }
}

export function environment(shell: Identity, env: NodeJS.ProcessEnv = process.env) {
  const result = { ...env }
  for (const name of Object.keys(result)) if (name.toUpperCase() === marker) delete result[name]
  result[marker] = shell.id
  return result
}

// A Windows process snapshot misses MSYS forks. Stop the command interpreters
// before their leaves, or a woken "wait" can run the next command. Rescan after
// each level so reparented children are still found by their inherited marker.
const script = `
matches() {
  local item
  while IFS= read -r -d '' item; do
    [[ $item != "$1" ]] || return 0
  done < "$2/environ"
  return 1
}
for ((pass=0; pass<12; pass++)); do
  unset parent branch
  declare -A parent branch
  for dir in /proc/[0-9]*; do
    pid=\${dir##*/}
    [[ $pid =~ ^[1-9][0-9]*$ && $pid != 1 && $pid != $$ ]] || continue
    matches "$1" "$dir" 2>/dev/null || continue
    ppid=$(<"$dir/ppid")
    win=$(<"$dir/winpid")
    [[ $ppid =~ ^[0-9]+$ && $win =~ ^[1-9][0-9]*$ && $win != "$3" ]] || continue
    parent[$pid]=$ppid
    branch[$ppid]=1
    echo "msys:$win"
  done
  if (( ! \${#parent[@]} )); then exit 0; fi
  roots=() leaves=() trees=()
  for pid in "\${!parent[@]}"; do
    [[ -z \${parent[\${parent[$pid]}]} ]] || continue
    if [[ -n \${branch[$pid]} ]]; then
      roots+=("$pid")
    else
      leaves+=("$pid")
    fi
  done
  if (( \${#roots[@]} )); then
    for pid in "\${roots[@]}"; do
      matches "$1" "/proc/$pid" 2>/dev/null && kill -KILL "$pid" 2>/dev/null
    done
    for ((i=0; i<25; i++)); do
      kill -0 "\${roots[@]}" 2>/dev/null || break
      /usr/bin/sleep 0.01
    done
    continue
  fi
  for pid in "\${leaves[@]}"; do
    matches "$1" "/proc/$pid" 2>/dev/null || continue
    win=$(<"/proc/$pid/winpid")
    [[ $win =~ ^[1-9][0-9]*$ && $win != "$3" ]] && trees+=(/PID "$win")
  done
  (( ! \${#trees[@]} )) || "$2" /T /F "\${trees[@]}"
  for pid in "\${leaves[@]}"; do
    matches "$1" "/proc/$pid" 2>/dev/null && kill -KILL "$pid" 2>/dev/null
  done
done
exit 1`

function valid(pid: number) {
  return Number.isSafeInteger(pid) && pid > 1 && pid <= 0xffffffff && pid !== process.pid
}

export function parents(output: string, pid: number) {
  const ids = new Set([pid])
  // Only the affected PID, never the parent in parentheses or arbitrary numbers.
  for (const line of output.split(/\r?\n/)) {
    const match = /^(?:msys:|[^()\d]*\bPID\s+)(\d+)\b/i.exec(line)
    if (match) ids.add(Number(match[1]))
  }
  return [...ids].filter(valid)
}

type Step = { file: string; args: string[]; timeout: number; env?: NodeJS.ProcessEnv }
type Result = { ok: boolean; output: string }

// Async cancellation and the synchronous exit hook must use the same order.
// Only caller-owned live children may be targeted by their numeric root PID.
export function* plan(pid: number, shell: Identity | undefined, alive: () => boolean): Generator<Step, void, Result> {
  if (!valid(pid)) throw new Error("Invalid shell PID")
  const system = win32.join(process.env.SystemRoot || "C:\\Windows", "System32")
  const taskkill = win32.join(system, "taskkill.exe")
  let output = ""
  if (shell) {
    const stopped = yield {
      file: shell.file,
      args: ["--noprofile", "--norc", "-c", script, "stop", marker + "=" + shell.id, taskkill, String(process.pid)],
      env: { ...process.env, BASH_ENV: "", ENV: "", MSYS2_ARG_CONV_EXCL: "*", MSYS_NO_PATHCONV: "1" },
      timeout: 2300,
    }
    output = stopped.output
  }
  if (alive()) {
    const killed = yield { file: taskkill, args: ["/T", "/F", "/PID", String(pid)], timeout: 900 }
    output += "\n" + killed.output
  }
  if (!shell) return
  // A suspended child can appear after the MSYS scan. Limit the sweep to
  // children born during this invocation whose original parent is now gone.
  const ids = parents(output, pid).slice(0, 2048)
  const sweep = [
    "$parents = @(" + ids.join(",") + ")",
    "$start = [DateTimeOffset]::FromUnixTimeMilliseconds(" + shell.since + ").LocalDateTime",
    "$all = Get-CimInstance Win32_Process -ErrorAction Stop",
    "$live = @($all | ForEach-Object { $_.ProcessId })",
    "$all | Where-Object { $parents -contains $_.ParentProcessId -and $live -notcontains $_.ParentProcessId" +
      " -and $_.CreationDate -ge $start -and $_.ProcessId -gt 1 -and $_.ProcessId -ne " +
      process.pid +
      " } | ForEach-Object { & (Join-Path $env:SystemRoot 'System32\\taskkill.exe') /T /F /PID $_.ProcessId }",
  ].join("; ")
  yield {
    file: win32.join(system, "WindowsPowerShell/v1.0/powershell.exe"),
    args: ["-NoProfile", "-NonInteractive", "-Command", sweep],
    timeout: 1300,
  }
}

function run(step: Step) {
  return new Promise<Result>((resolve) => {
    const child = spawn(step.file, step.args, {
      env: step.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    })
    let output = ""
    const timer = setTimeout(() => {
      child.stdout?.destroy()
      child.kill()
      child.unref()
      finish(false)
    }, step.timeout)
    function finish(ok: boolean) {
      clearTimeout(timer)
      resolve({ ok, output })
    }
    child.stdout?.on("error", () => finish(false))
    child.stdout?.on("data", (chunk: Buffer) => {
      if (output.length < 65536) output += chunk.toString().slice(0, 65536 - output.length)
    })
    child.once("error", () => finish(false))
    child.once("close", (code) => finish(code === 0))
  })
}

export async function stop(pid: number, shell: Identity | undefined, alive: () => boolean) {
  const steps = plan(pid, shell, alive)
  let next = steps.next()
  while (!next.done) {
    const result = await run(next.value).catch(() => ({ ok: false, output: "" }))
    if (!result.ok) log.warn("cleanup.step.failed", { pid, step: win32.basename(next.value.file) })
    next = steps.next(result)
  }
}

export function stopSync(pid: number, shell: Identity | undefined, alive: () => boolean) {
  const steps = plan(pid, shell, alive)
  let next = steps.next()
  while (!next.done) {
    const step = next.value
    const result = spawnSync(step.file, step.args, {
      windowsHide: true,
      env: step.env,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      timeout: step.timeout,
      maxBuffer: 65536,
    })
    next = steps.next({ ok: result.status === 0, output: result.stdout ?? "" })
  }
}

// The CLI can call process.exit before Effect has disposed its scopes.
const foreground = new Set<() => void>()
function shutdown() {
  for (const close of foreground) {
    try {
      close()
    } catch {
      // Continue stopping the other commands during synchronous shutdown.
    }
  }
}

export function protect(pid: number, shell: Identity, alive: () => boolean) {
  const close = () => {
    if (alive()) stopSync(pid, shell, alive)
  }
  if (!foreground.size) process.on("exit", shutdown)
  foreground.add(close)
  return () => {
    foreground.delete(close)
    if (!foreground.size) process.off("exit", shutdown)
  }
}

export * as WindowsShell from "./windows-shell"
