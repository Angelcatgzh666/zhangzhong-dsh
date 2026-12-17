#requires -Version 5.1
# Start the ZhongDsh bridge manually (foreground) from the installed copy.
$ErrorActionPreference = "Stop"
$dir = Join-Path $env:LOCALAPPDATA "zhongdsh-bridge"
if (-not (Test-Path (Join-Path $dir "cli.mjs"))) { Write-Host "Not installed. Run install-windows.ps1 first."; exit 1 }
Set-Location $dir
& node cli.mjs @args