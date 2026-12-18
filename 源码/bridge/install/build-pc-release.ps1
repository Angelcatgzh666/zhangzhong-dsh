#requires -Version 5.1
<#
  Build a self-contained PC release zip (bundled Node runtime + bridge + pairing helper + guide).
  Usage:
    powershell -ExecutionPolicy Bypass -File build-pc-release.ps1 -Version 0.4.0 -NodeExe C:\path\to\node.exe
#>
param(
  [string]$Version = "0.6.1",
  [Parameter(Mandatory = $true)][string]$NodeExe,
  [string]$OutDir = "",
  [string]$NodeLicense = "",
  [string]$StageDir = ""
)
$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath $NodeExe)) { throw "NodeExe not found: $NodeExe" }
$nodeItem = Get-Item -LiteralPath $NodeExe
if ($nodeItem.Name -ne "node.exe") { throw "NodeExe must point to node.exe" }

$bridgeRoot = Split-Path -Parent $PSScriptRoot
$repoRoot = Split-Path -Parent (Split-Path -Parent $bridgeRoot)
if (-not $OutDir) { $OutDir = Join-Path $repoRoot "安装包" }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$cleanupStage = $false
if (-not $StageDir) {
  $StageDir = Join-Path $env:TEMP ("zhongdsh-pc-stage-" + [guid]::NewGuid().ToString("N"))
  $cleanupStage = $true
}
if (Test-Path -LiteralPath $StageDir) { Remove-Item -LiteralPath $StageDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $StageDir | Out-Null

# Copy bridge and install assets.
foreach ($name in @("cli.mjs", "watchdog.mjs", "package.json", "src", "install")) {
  $from = Join-Path $bridgeRoot $name
  if (-not (Test-Path -LiteralPath $from)) { throw "Missing bridge file/dir: $from" }
  Copy-Item -LiteralPath $from -Destination (Join-Path $StageDir $name) -Recurse -Force
}
$stagedBuildScript = Join-Path $StageDir "install\build-pc-release.ps1"
if (Test-Path -LiteralPath $stagedBuildScript) { Remove-Item -LiteralPath $stagedBuildScript -Force }
$stagedTest = Join-Path $StageDir "test"
if (Test-Path -LiteralPath $stagedTest) { Remove-Item -LiteralPath $stagedTest -Recurse -Force }

# Bundled portable Node runtime.
$runtimeDir = Join-Path $StageDir "runtime"
New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null
Copy-Item -LiteralPath $NodeExe -Destination (Join-Path $runtimeDir "node.exe") -Force
if ($NodeLicense -and (Test-Path -LiteralPath $NodeLicense)) {
  Copy-Item -LiteralPath $NodeLicense -Destination (Join-Path $runtimeDir "NODE-LICENSE.txt") -Force
}

# Project license and install instructions at package root.
$lic = Join-Path $repoRoot "LICENSE"
if (Test-Path -LiteralPath $lic) { Copy-Item -LiteralPath $lic -Destination (Join-Path $StageDir "LICENSE") -Force }
$readme = Join-Path $bridgeRoot "install\README-INSTALL.txt"
if (Test-Path -LiteralPath $readme) { Copy-Item -LiteralPath $readme -Destination (Join-Path $StageDir "README-INSTALL.txt") -Force }

$notice = @"
ZhongDsh PC package third-party notices
- Node.js runtime: Copyright Node.js contributors, MIT license (https://nodejs.org/)
- qrcode-generator (install\qrcode.js): Copyright (c) 2009 Kazuhiko Arase, MIT license
"@
Set-Content -LiteralPath (Join-Path $StageDir "THIRD-PARTY-NOTICES.txt") -Value $notice -Encoding UTF8

# Root double-click installer wrapper.
$installCmd = @'
@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install\install-windows.ps1" %*
if errorlevel 1 pause
'@
Set-Content -LiteralPath (Join-Path $StageDir "install.cmd") -Value $installCmd -Encoding ASCII

$zipName = "zhangzhong-dsh-pc-$Version-win-x64.zip"
$zipPath = Join-Path $OutDir $zipName
if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($StageDir, $zipPath, [System.IO.Compression.CompressionLevel]::Optimal, $false)
$hash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLower()
$shaPath = "$zipPath.sha256"
Set-Content -LiteralPath $shaPath -Value ("$hash  $zipName") -Encoding ASCII

if ($cleanupStage) {
  Remove-Item -LiteralPath $StageDir -Recurse -Force
}
Write-Host "Built: $zipPath"
Write-Host "SHA256: $hash"
Write-Host "Size: $((Get-Item -LiteralPath $zipPath).Length) bytes"
Write-Host "Stage: $StageDir"