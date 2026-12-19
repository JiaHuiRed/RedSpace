# Read-only, local Windows process inventory. Do not emit command lines, paths or window titles.
# If multiple installations are running, select the desired process with -RootProcessId.
[CmdletBinding()]
param([uint32]$RootProcessId, [switch]$AsJson)
$ErrorActionPreference = "Stop"
$items = @(Get-CimInstance Win32_PerfRawData_PerfProc_Process | Where-Object { $_.IDProcess -gt 0 })
if (!$RootProcessId) {
  $appIds = @($items | Where-Object { $_.Name -match '^RedSpace(?: Dev| v[\d.]+)?(?:#\d+)?$' } | ForEach-Object { $_.IDProcess })
  $roots = @($items | Where-Object { $_.IDProcess -in $appIds -and $_.CreatingProcessID -notin $appIds })
  if ($roots.Count -ne 1) {
    throw ("Select an application with -RootProcessId. Candidate PIDs: " + ($roots.IDProcess -join ", "))
  }
  $RootProcessId = $roots[0].IDProcess
}
if ($RootProcessId -notin $items.IDProcess) { throw "Root process is no longer running." }
$ids = [Collections.Generic.HashSet[uint32]]::new()
[void]$ids.Add($RootProcessId)
do {
  $size = $ids.Count
  foreach ($item in $items) {
    if ($ids.Contains($item.CreatingProcessID)) { [void]$ids.Add($item.IDProcess) }
  }
} while ($size -ne $ids.Count)

# Limit WMI queries to the selected process tree. A short-lived process may be gone already.
$children = @($items | Where-Object { $ids.Contains($_.IDProcess) })
$commands = @{}
for ($offset = 0; $offset -lt $children.Count; $offset += 32) {
  $filter = ($children | Select-Object -Skip $offset -First 32 | ForEach-Object { "ProcessId = " + $_.IDProcess }) -join " OR "
  foreach ($process in (Get-CimInstance Win32_Process -Filter $filter -Property ProcessId,CommandLine)) {
    $commands[[uint32]$process.ProcessId] = $process.CommandLine
  }
}
function Get-RedSpaceRole([string]$ProcessName, [string]$Arguments) {
  $kind = ($ProcessName -replace '#\d+$','') -replace '\.exe$',''
  switch -Regex ($kind) {
    '^conhost$' { return 'conhost' }
    '^Godot' { return 'Godot' }
    '^(fff-mcp|rg|markitdown-mcp|cmd|pwsh|powershell|bash|git)$' { return $kind.ToLowerInvariant() }
    '^python(w|3)?$' { return 'Python' }
    '^(node|bun|RedSpace.*)$' {
      switch -Regex ($Arguments) {
        '--windows-job-runner\b' { return 'Job runner' }
        '--pet-host\b' { return 'Pet host' }
        '--type=renderer\b' { return 'Renderer' }
        '--type=gpu-process\b' { return 'GPU' }
        '--type=crashpad-handler\b' { return 'Crash reporter' }
        'node\.mojom\.NodeService' { return 'Node utility' }
        'network\.mojom\.NetworkService' { return 'Network utility' }
        '--type=utility\b' { return 'Utility' }
        'webqa-server[\\/]' { return 'WebQA' }
        'seed[\\/]search-server[\\/]' { return 'Web search' }
        'mcp-su-prememory-local[\\/]' { return 'Local memory' }
        'mcp-process-mgmt[\\/]' { return 'Process manager' }
      }
      if ($kind -match '^RedSpace') { return 'RedSpace' }
      return $kind.ToLowerInvariant()
    }
  }
  return 'Other'
}
$rows = @(foreach ($item in $children) {
  $number = [uint32]$item.IDProcess
  [pscustomobject]@{
    PID = $number
    Parent = $item.CreatingProcessID
    Role = Get-RedSpaceRole $item.Name $commands[$number]
    PrivateWS_MiB = [Math]::Round($item.WorkingSetPrivate / 1MB, 2)
    PrivateBytes_MiB = [Math]::Round($item.PrivateBytes / 1MB, 2)
  }
})
if ($AsJson) { ConvertTo-Json -InputObject $rows -Compress; return }
$rows | Sort-Object PrivateWS_MiB -Descending | Format-Table -AutoSize
"Processes {0}   Private working set {1:N1} MiB   Private bytes {2:N1} MiB" -f $rows.Count,
  (($children | Measure-Object WorkingSetPrivate -Sum).Sum / 1MB),
  (($children | Measure-Object PrivateBytes -Sum).Sum / 1MB)
