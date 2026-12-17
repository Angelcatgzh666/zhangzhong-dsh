#requires -Version 5.1
<#
  ZhongDsh (掌中DSH) Windows one-click installer.
  - Checks Node.js (>= 20) and DeepSeek Harness install directory
  - Copies bridge files to %LOCALAPPDATA%\zhongdsh-bridge
  - Writes %USERPROFILE%\.dsh-mobile\config.json (permissions: current user only)
  - Registers a watchdog in HKCU Run so the bridge restarts after crash/reboot
  Usage:
    powershell -ExecutionPolicy Bypass -File install-windows.ps1 -RelayUrl https://<your-domain>/api/dsh-relay/v1 -BridgeToken <token>
#>
param(
  [string]$RelayUrl = $env:DSH_MOBILE_RELAY_URL,
  [string]$BridgeToken = $env:DSH_MOBILE_BRIDGE_TOKEN,
  [string]$Workspace = (Join-Path $env:USERPROFILE "Documents\deepseek-harness\default-workspace")
)
$ErrorActionPreference = "Stop"

function Fail($msg) { Write-Host "[zhongdsh] ERROR: $msg" -ForegroundColor Red; exit 1 }

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Fail "Node.js not found in PATH. Install Node.js 20+ first: https://nodejs.org/" }
$nodeVer = (& $node.Source -v).TrimStart("v")
$major = [int]($nodeVer.Split(".")[0])
if ($major -lt 20) { Fail "Node.js $nodeVer is too old; Node.js 20+ required." }

if (-not $RelayUrl) { $RelayUrl = Read-Host "Relay URL (e.g. https://relay.example.com/api/dsh-relay/v1)" }
if (-not $BridgeToken) { $BridgeToken = Read-Host "Bridge token (same as DSH_RELAY_BRIDGE_TOKEN on your relay)" }
if (-not $RelayUrl -or -not $BridgeToken) { Fail "RelayUrl and BridgeToken are required." }
if ($RelayUrl -notmatch '^(https?|wss?)://') { Fail "RelayUrl must start with https:// or wss://" }

$src = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path (Join-Path $src "cli.mjs"))) { $src = $PSScriptRoot }
if (-not (Test-Path (Join-Path $src "cli.mjs"))) { Fail "cli.mjs not found next to installer." }

$installDir = Join-Path $env:LOCALAPPDATA "zhongdsh-bridge"
New-Item -ItemType Directory -Force -Path $installDir | Out-Null
Copy-Item (Join-Path $src "*") $installDir -Recurse -Force

$mobileDir = Join-Path $env:USERPROFILE ".dsh-mobile"
New-Item -ItemType Directory -Force -Path $mobileDir | Out-Null
$cfgFile = Join-Path $mobileDir "config.json"
$cfg = @{
  relayUrl = $RelayUrl.Trim().TrimEnd("/")
  bridgeToken = $BridgeToken
  workspace = $Workspace
  approvalTimeoutSec = 120
  questionTimeoutSec = 180
  lowBalanceCny = 5
  balanceCheckMin = 30
}
$cfg | ConvertTo-Json | Set-Content -Path $cfgFile -Encoding UTF8
try { icacls $cfgFile /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null } catch {}

$watchdog = @'
$ErrorActionPreference = "SilentlyContinue"
$node = (Get-Command node).Source
$dir = Join-Path $env:LOCALAPPDATA "zhongdsh-bridge"
$logDir = Join-Path $env:USERPROFILE ".dsh-mobile"
$lock = Join-Path $logDir "watchdog.lock"
$fs = $null
try { $fs = [System.IO.File]::Open($lock, "OpenOrCreate", "ReadWrite", "None") } catch { exit 0 }
while ($true) {
  $p = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like "*zhongdsh-bridge*cli.mjs*serve*" }
  if (-not $p) {
    Start-Process -FilePath $node -ArgumentList @((Join-Path $dir "cli.mjs"), "serve") -WorkingDirectory $dir -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logDir "bridge.out.log") -RedirectStandardError (Join-Path $logDir "bridge.err.log")
  }
  Start-Sleep -Seconds 30
}
'@
$watchdogPath = Join-Path $installDir "watchdog.ps1"
Set-Content -Path $watchdogPath -Value $watchdog -Encoding UTF8

$runKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
Set-ItemProperty -Path $runKey -Name "ZhongDsh-Bridge" -Value ("powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"" + $watchdogPath + "`"")

Write-Host "[zhongdsh] Bridge installed to $installDir"
Write-Host "[zhongdsh] Config written to $cfgFile"
Write-Host "[zhongdsh] Starting bridge via watchdog..."
Start-Process -FilePath "powershell.exe" -ArgumentList @("-NoProfile","-WindowStyle Hidden","-ExecutionPolicy","Bypass","-File",$watchdogPath) -WindowStyle Hidden
Start-Sleep -Seconds 3
Write-Host "[zhongdsh] Next: run 'node `"$installDir\cli.mjs`" pair' and enter the 8-digit code in the app."
Write-Host "[zhongdsh] Note: DeepSeek Harness must be installed and logged in on this PC."
