$ErrorActionPreference = 'Stop'
$ideRoot = Split-Path $PSScriptRoot -Parent
$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if ($nodeCommand -and (Get-Command npm -ErrorAction SilentlyContinue)) {
  & $nodeCommand.Source -e "process.exit(Number(process.versions.node.split('.')[0])>=22?0:1)"
  if ($LASTEXITCODE -eq 0) { & $nodeCommand.Source "$ideRoot/scripts/portable-start.mjs" @args; exit $LASTEXITCODE }
}
$nodeVersion = 'v22.23.2'
$nodeArch = if ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq 'Arm64') { 'arm64' } else { 'x64' }
$nodeName = "node-$nodeVersion-win-$nodeArch"
$runtime = Join-Path $ideRoot '.portable/runtime'
$nodeFile = Join-Path $runtime "$nodeName/node.exe"
if (!(Test-Path $nodeFile)) {
  New-Item -ItemType Directory -Force $runtime | Out-Null
  $download = Join-Path $runtime ([guid]::NewGuid().ToString())
  New-Item -ItemType Directory $download | Out-Null
  try {
    Invoke-WebRequest "https://nodejs.org/dist/$nodeVersion/SHASUMS256.txt" -OutFile "$download/checksums"
    Invoke-WebRequest "https://nodejs.org/dist/$nodeVersion/$nodeName.zip" -OutFile "$download/$nodeName.zip"
    $expected = ((Get-Content "$download/checksums" | Where-Object { $_ -match "  $([regex]::Escape($nodeName)).zip$" }) -split '\s+')[0]
    if (!$expected -or (Get-FileHash "$download/$nodeName.zip" -Algorithm SHA256).Hash.ToLower() -ne $expected) { throw 'Node checksum mismatch' }
    Expand-Archive "$download/$nodeName.zip" $runtime
  } finally { Remove-Item $download -Recurse -Force }
}
$env:PATH = "$(Split-Path $nodeFile -Parent);$env:PATH"
& $nodeFile "$ideRoot/scripts/portable-start.mjs" @args
exit $LASTEXITCODE
