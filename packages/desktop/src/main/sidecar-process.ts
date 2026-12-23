import { execFile } from "node:child_process"
import path from "node:path"
import { promisify } from "node:util"

// Use the Electron process handle even on forced exits. Killing a whole
// sidecar tree would also kill detached jobs which have opted out of cleanup.
export function stopSidecarRoot(child: { kill(): boolean }) {
  try {
    child.kill()
  } catch {
    // The process may have exited between the timeout and the stop request.
  }
}

export type ProcessIdentity = { pid: number; parent: number; created: number }
export type Target = ProcessIdentity & { descendants: boolean }

const run = promisify(execFile)

async function powershell(script: string) {
  const exe = path.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  )
  const result = await run(exe, ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true,
    timeout: 10_000,
    encoding: "utf8",
  })
  return result.stdout.trim()
}

export function validPid(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 1 && value <= 0xffffffff
}

export async function snapshot(pid: number): Promise<ProcessIdentity[]> {
  if (!validPid(pid)) return []
  const out = await powershell(`
    $ErrorActionPreference = 'Stop'
    $rows = @(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid} OR ParentProcessId = ${pid}" |
      Where-Object { $_.CreationDate } | ForEach-Object {
        @{ pid = $_.ProcessId; parent = $_.ParentProcessId; created = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }
      })
    ConvertTo-Json -Compress -InputObject $rows
  `)
  const rows: unknown = JSON.parse(out)
  return Array.isArray(rows) ? rows : []
}

// Recheck creation time with a live handle held across taskkill. The handle
// pins the PID while /T walks an owned MCP or managed-shell subtree. Never
// pass /T for the utility process itself, including during startup recovery.
export async function terminate(targets: Target[]) {
  if (!targets.length) return
  const commands = targets.map(({ pid, created, descendants }) => {
    if (!validPid(pid) || pid === process.pid || !Number.isSafeInteger(created) || created <= 0) {
      throw new Error("Invalid process identity")
    }
    return "Stop-Owned " + pid + " " + created + (descendants ? " $true" : " $false")
  })
  await powershell(`
    $ErrorActionPreference = 'Stop'
    function Stop-Owned([long]$idToStop, [long]$created, [bool]$tree) {
      $p = Get-Process -Id $idToStop -ErrorAction SilentlyContinue
      if (!$p) { return }
      try {
        $null = $p.Handle
        if ($p.HasExited -or ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() -ne $created) { return }
        if ($tree) {
          & "$env:SystemRoot\\System32\\taskkill.exe" /F /T /PID $idToStop | Out-Null
          if ($LASTEXITCODE -ne 0 -and !$p.HasExited) { $script:failed = $true }
        }
        else { $p.Kill() }
      } catch {
        if (!$p.HasExited) { $script:failed = $true }
      } finally { $p.Dispose() }
    }
    ${commands.join("\n")}
    if ($script:failed) { exit 1 }
  `)
}
