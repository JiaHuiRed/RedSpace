# Use a dedicated interactive test desktop. The native fixtures create their own windows.
param([switch]$RequireWgc)
$ErrorActionPreference = "Stop"
if ([Environment]::OSVersion.Platform -ne "Win32NT" -or $env:PROCESSOR_ARCHITECTURE -ne "AMD64" -or
    -not [Environment]::UserInteractive -or [Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) {
  throw "Computer Use smoke requires an interactive Windows x64 desktop."
}

$previous = $env:REDSPACE_CUA_WINDOWS_SMOKE
$previousWgc = $env:REDSPACE_CUA_REQUIRE_WGC
$report = [IO.Path]::GetTempFileName()
Push-Location -LiteralPath (Join-Path $PSScriptRoot "../../packages/redspace")
try {
  $env:REDSPACE_CUA_WINDOWS_SMOKE = "1"
  if ($RequireWgc) { $env:REDSPACE_CUA_REQUIRE_WGC = "1" }
  bun test --timeout 45000 --reporter=junit --reporter-outfile="$report" ./test/computer-use/
  if ($LASTEXITCODE -ne 0) { throw "Computer Use tests failed (exit $LASTEXITCODE)." }

  # Bun exits successfully when platform or opt-in conditions skip the native fixtures.
  [xml]$results = [IO.File]::ReadAllText($report)
  if ([int]$results.testsuites.tests -lt 1 -or [int]$results.testsuites.skipped -ne 0) {
    throw "Expected a nonempty Computer Use suite with no skipped tests."
  }
} finally {
  $env:REDSPACE_CUA_WINDOWS_SMOKE = $previous
  $env:REDSPACE_CUA_REQUIRE_WGC = $previousWgc
  Pop-Location
  Remove-Item -LiteralPath $report -Force
}
