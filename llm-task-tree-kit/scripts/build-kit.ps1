$ErrorActionPreference = "Stop"
$Kit = Split-Path -Parent $MyInvocation.MyCommand.Path | Split-Path -Parent
$Publisher = Join-Path (Split-Path -Parent $Kit) "scripts/sync-runtime-copies.mjs"
if (-not (Test-Path -LiteralPath $Publisher)) {
  throw "Publish from the source repository; installed Kits must not rebuild from project files."
}
& node $Publisher --write
if ($LASTEXITCODE -ne 0) { throw "Shared Kit publication failed" }
Write-Host "Published canonical Kit; project files were not imported."
