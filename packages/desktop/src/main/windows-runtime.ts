import { execFile } from "node:child_process"
import { join } from "node:path"
import { promisify } from "node:util"

const run = promisify(execFile)

// Windows PowerShell 5.1 is built in. Read the counters once and do not include the probe
// or its own console host. Only ask for command lines in this tree, and never emit them.
const probe = String.raw`
$ErrorActionPreference = 'Stop'
$items = @(Get-CimInstance Win32_PerfRawData_PerfProc_Process | Where-Object { $_.IDProcess -gt 0 -and $_.IDProcess -ne $PID })
$ids = [Collections.Generic.HashSet[uint32]]::new()
[void]$ids.Add(${process.pid})
do {
  $size = $ids.Count
  foreach ($item in $items) {
    if ($ids.Contains($item.CreatingProcessID)) { [void]$ids.Add($item.IDProcess) }
  }
} while ($ids.Count -ne $size)
$tree = @($items | Where-Object { $ids.Contains($_.IDProcess) })
$apps = '^(node|bun|electron|RedSpace(?: Dev| Beta| v[\d.]+)?)(?:\.exe)?(?:#\d+)?$'
$candidates = @($tree | Where-Object { $_.Name -match $apps })
$commands = @{}
for ($i = 0; $i -lt $candidates.Count; $i += 32) {
  $filter = ($candidates | Select-Object -Skip $i -First 32 | ForEach-Object { 'ProcessId = ' + $_.IDProcess }) -join ' OR '
  foreach ($p in (Get-CimInstance Win32_Process -Filter $filter -Property ProcessId,CommandLine)) {
    $commands[[uint32]$p.ProcessId] = $p.CommandLine
  }
}
function Get-Role([string]$image, [string]$command) {
  $name = ($image -replace '#\d+$','' -replace '\.exe$','').ToLowerInvariant()
  if ($image -match $apps) {
    if ($command -match '--windows-job-runner\b') { return 'job-runner' }
    if ($name -in 'node','bun') {
      if ($command -match 'mcp-process-mgmt[\\/]') { return 'process-manager' }
      if ($command -match 'mcp-su-prememory-local[\\/]') { return 'local-memory' }
      if ($command -match 'webqa-server[\\/]') { return 'webqa' }
      if ($command -match 'seed[\\/]search-server[\\/]') { return 'web-search' }
      return $name
    }
    if ($command -match '--type=crashpad-handler\b') { return 'crash-reporter' }
    if ($command -match '--type=renderer\b') { return 'renderer' }
    if ($command -match '--type=gpu-process\b') { return 'gpu' }
    if ($command -match 'network\.mojom\.NetworkService') { return 'network' }
    if ($command -match '--type=utility\b') { return 'utility' }
    if ($command -match '--pet-host\b') { return 'pet-host' }
    return 'electron'
  }
  if ($name -match '^godot') { return 'godot' }
  if ($name -match '^python(w|3)?$') { return 'python' }
  if ($name -in 'conhost','fff-mcp','markitdown-mcp','rg','git','cmd','powershell','pwsh','bash') { return $name }
  return 'other'
}
$rows = @(foreach ($item in $tree) {
  $id = [uint32]$item.IDProcess
  [pscustomobject]@{
    pid = $id
    parentPid = $item.CreatingProcessID
    role = Get-Role $item.Name ($commands[$id])
    workingSetBytes = $item.WorkingSet
    privateWorkingSetBytes = $item.WorkingSetPrivate
    privateBytes = $item.PrivateBytes
  }
})
ConvertTo-Json -InputObject $rows -Compress
`

export async function readWindowsTree(): Promise<unknown> {
  const exe = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  const { stdout } = await run(exe, ["-NoProfile", "-NonInteractive", "-Command", probe], {
    windowsHide: true,
    timeout: 10_000,
    maxBuffer: 1024 * 1024,
    encoding: "utf8",
  })
  return JSON.parse(stdout)
}
