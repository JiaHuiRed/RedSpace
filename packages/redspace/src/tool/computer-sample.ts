import { AppProcess } from "@redcode-ai/core/process"
import { Duration, Effect } from "effect"
import { ChildProcess } from "effect/process"
import os from "node:os"

// No command lines, windows or executable paths. Compare CPU time only for matching process instances.
const windows = String.raw`
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$first = @{}
Get-Process | ForEach-Object {
  if ($_.Id -and $null -ne $_.CPU -and $_.StartTime) {
    $first[$_.Id] = @{cpu=$_.CPU; started=$_.StartTime.Ticks}
  }
}
$clock = [Diagnostics.Stopwatch]::StartNew()
Start-Sleep -Milliseconds 1200
$second = Get-Process
$elapsed = $clock.Elapsed.TotalSeconds
$rows = foreach ($p in $second) {
  $prior = $first[$p.Id]
  if ($prior -and $null -ne $p.CPU -and $prior.started -eq $p.StartTime.Ticks) {
    [pscustomobject]@{pid=$p.Id;name=$p.ProcessName;workingSetBytes=$p.WorkingSet64;
      cpuPercent=[math]::Round(100*($p.CPU-$prior.cpu)/$elapsed/[Environment]::ProcessorCount,2)}
  }
}
$disk = Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk -Filter "Name='_Total'" -ErrorAction SilentlyContinue
@{sampleSeconds=$elapsed;topCpu=@($rows | Sort-Object cpuPercent -Descending | Select-Object -First 8);
  topMemory=@($rows | Sort-Object workingSetBytes -Descending | Select-Object -First 8);
  diskBytesPerSecond=$disk.DiskBytesPersec} | ConvertTo-Json -Depth 4 -Compress
`

function counters() {
  const cpus = os.cpus()
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)
  return { idle: sum(cpus.map((row) => row.times.idle)), total: sum(cpus.flatMap((row) => Object.values(row.times))) }
}

export const sample = Effect.fn("Environment.sample")(function* () {
  const appProcess = yield* AppProcess.Service
  const start = Date.now()
  const before = counters()
  const processes = process.platform === "win32"
    ? yield* appProcess.run(
        ChildProcess.make("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", windows]),
        { timeout: Duration.seconds(12), maxOutputBytes: 16_384 },
      ).pipe(
        Effect.map((result) => JSON.parse(result.stdout.toString("utf8").trim()) as unknown),
        Effect.catchCause(() => Effect.succeed({ unavailable: "Windows counters unavailable" })),
      )
    : yield* Effect.sleep("1200 millis").pipe(Effect.as({ unavailable: "Process sampling requires Windows" }))
  const after = counters()
  return {
    source: "RedSpace server host", host: os.hostname(), platform: process.platform,
    sampledAt: new Date(start).toISOString(), elapsedMs: Date.now() - start,
    cpuPercent: after.total > before.total
      ? Math.round(1000 * (1 - (after.idle - before.idle) / (after.total - before.total))) / 10 : undefined,
    freeBytes: os.freemem(), totalBytes: os.totalmem(), processes,
  }
})
