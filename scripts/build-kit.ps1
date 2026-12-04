$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path | Split-Path -Parent
$Kit = Join-Path $Root "llm-task-tree-kit"
if (-not (Test-Path -LiteralPath (Join-Path $Kit "server.js"))) {
  throw "Canonical llm-task-tree-kit not found"
}
# Program source belongs to the shared Kit. Distribution must never reverse it.
& node (Join-Path $Root "scripts/sync-runtime-copies.mjs") --write
if ($LASTEXITCODE -ne 0) { throw "Shared Kit publication failed" }
Write-Host "Published shared llm-task-tree-kit to distribution copies."
