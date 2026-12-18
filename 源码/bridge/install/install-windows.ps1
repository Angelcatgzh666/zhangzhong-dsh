#requires -Version 5.1
<#
  ZhongDsh (掌中DSH) Windows installer.
  - Works without system Node.js when the release package contains runtime\node.exe
  - Copies bridge files to %LOCALAPPDATA%\zhongdsh-bridge (no admin required)
  - Writes ~/.dsh-mobile/config.json (current-user ACL)
  - Registers hidden watchdog in HKCU Run and creates Pair Helper shortcut
  Usage (packaged):
    double-click install.cmd
  Usage (scripted/test):
    powershell -ExecutionPolicy Bypass -File install-windows.ps1 -RelayUrl https://relay.example.com/api/dsh-relay/v1 -BridgeToken <token>
#>
param(
  [string]$RelayUrl = $env:DSH_MOBILE_RELAY_URL,
  [string]$BridgeToken = $env:DSH_MOBILE_BRIDGE_TOKEN,
  [string]$Workspace = (Join-Path $env:USERPROFILE "Documents\deepseek-harness\default-workspace"),
  [string]$DshInstallDir = $env:DSH_INSTALL_DIR,
  [string]$InstallDir = "",
  [string]$ConfigDir = "",
  [string]$ChannelId = "",
  [switch]$NoStartup,
  [switch]$NoStart,
  [switch]$NoBrowser,
  [switch]$NoShortcut,
  [switch]$SkipDshCheck
)
$ErrorActionPreference = "Stop"

function Fail($msg) { Write-Host "[zhongdsh] ERROR: $msg" -ForegroundColor Red; exit 1 }

function Copy-TreeMerge {
  param([string]$From, [string]$To)
  New-Item -ItemType Directory -Force -Path $To | Out-Null
  Get-ChildItem -LiteralPath $From -Force | ForEach-Object {
    $childTo = Join-Path $To $_.Name
    if ($_.PSIsContainer) {
      Copy-TreeMerge -From $_.FullName -To $childTo
    } else {
      Copy-Item -LiteralPath $_.FullName -Destination $childTo -Force
    }
  }
}

if (-not $InstallDir) { $InstallDir = Join-Path $env:LOCALAPPDATA "zhongdsh-bridge" }
if (-not $ConfigDir) {
  if ($env:DSH_MOBILE_HOME) { $ConfigDir = $env:DSH_MOBILE_HOME }
  else { $ConfigDir = Join-Path $env:USERPROFILE ".dsh-mobile" }
}

$src = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path (Join-Path $src "cli.mjs"))) { $src = $PSScriptRoot }
if (-not (Test-Path (Join-Path $src "cli.mjs"))) { Fail "cli.mjs not found next to installer." }

# Runtime: prefer bundled portable Node, fall back to system Node only for source/dev installs.
$bundledNode = Join-Path $src "runtime\node.exe"
$nodeExe = ""
if (Test-Path -LiteralPath $bundledNode) {
  $nodeExe = $bundledNode
  Write-Host "[zhongdsh] Using bundled portable Node runtime."
} else {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) { Fail "Bundled runtime\node.exe not found and system Node.js is unavailable." }
  $nodeExe = $nodeCmd.Source
}
$nodeVer = (& $nodeExe -v).Trim().TrimStart("v")
$major = 0
try { $major = [int]($nodeVer.Split(".")[0]) } catch { $major = 0 }
if ($major -lt 20) { Fail "Node.js $nodeVer is too old; Node.js 20+ required." }

# DSH location: default path, existing config, parameter, or interactive prompt.
if (-not $DshInstallDir) {
  $cfgCandidate = Join-Path $ConfigDir "config.json"
  if (Test-Path -LiteralPath $cfgCandidate) {
    try {
      $oldCfg = Get-Content -LiteralPath $cfgCandidate -Raw | ConvertFrom-Json
      if ($oldCfg.dshInstallDir) { $DshInstallDir = [string]$oldCfg.dshInstallDir }
    } catch { }
  }
}
if (-not $DshInstallDir) { $DshInstallDir = Join-Path $env:LOCALAPPDATA "Programs\DeepSeek Harness" }
$dshExe = Join-Path $DshInstallDir "DeepSeek Harness.exe"
if (-not (Test-Path -LiteralPath $dshExe)) {
  if ($SkipDshCheck) {
    Write-Host "[zhongdsh] WARNING: DeepSeek Harness not found at $DshInstallDir (smoke mode skips check)." -ForegroundColor Yellow
  } else {
    Write-Host "[zhongdsh] DeepSeek Harness not found at: $DshInstallDir"
    Write-Host "[zhongdsh] Install and sign in to DeepSeek Harness first, then run this installer again."
    $entered = Read-Host "Press Enter to use the default path, or paste the DeepSeek Harness install directory"
    if ($entered) {
      $DshInstallDir = $entered.Trim().Trim('"')
      $dshExe = Join-Path $DshInstallDir "DeepSeek Harness.exe"
    }
    if (-not (Test-Path -LiteralPath $dshExe)) { Fail "DeepSeek Harness.exe not found. Please install DeepSeek Harness first." }
  }
}

if (-not $RelayUrl) { $RelayUrl = Read-Host "Relay URL (e.g. https://relay.example.com/api/dsh-relay/v1)" }
if (-not $BridgeToken) { $BridgeToken = Read-Host "Bridge token (same as DSH_RELAY_BRIDGE_TOKEN on your relay)" }
if (-not $RelayUrl -or -not $BridgeToken) { Fail "RelayUrl and BridgeToken are required." }
if ($RelayUrl -notmatch '^(https?|wss?)://') { Fail "RelayUrl must start with https:// or wss://" }

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$srcFull = [System.IO.Path]::GetFullPath($src).TrimEnd('\')
$dstFull = [System.IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
if ($srcFull -ne $dstFull) {
  $skipNames = @("test", ".git", ".gitignore", "dev-client.mjs")
  Get-ChildItem -LiteralPath $src -Force | Where-Object { $_.Name -notin $skipNames } | ForEach-Object {
    if ($_.PSIsContainer) {
      Copy-TreeMerge -From $_.FullName -To (Join-Path $InstallDir $_.Name)
    } else {
      Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $InstallDir $_.Name) -Force
    }
  }
  # Clean stale nested folders left by older installer versions (src\src, install\install, runtime\runtime)
  foreach ($nested in @("src\src", "install\install", "runtime\runtime")) {
    $stale = Join-Path $InstallDir $nested
    if (Test-Path -LiteralPath $stale) { Remove-Item -LiteralPath $stale -Recurse -Force -ErrorAction SilentlyContinue }
  }
}

$mobileDir = $ConfigDir
New-Item -ItemType Directory -Force -Path $mobileDir | Out-Null
$cfgFile = Join-Path $mobileDir "config.json"
$oldCfg = $null
if (Test-Path -LiteralPath $cfgFile) {
  try { $oldCfg = Get-Content -LiteralPath $cfgFile -Raw | ConvertFrom-Json } catch { $oldCfg = $null }
}
# 多电脑隔离：新装自动生成独立通道；升级保留原通道；旧版无 channelId 配置保持默认通道（已配对手机不受影响）
$resolvedChannel = ""
if ($ChannelId) {
  $resolvedChannel = $ChannelId.Trim()
} elseif ($oldCfg -ne $null -and ($oldCfg.PSObject.Properties.Name -contains "channelId")) {
  $resolvedChannel = [string]$oldCfg.channelId
} elseif ($oldCfg -ne $null) {
  $resolvedChannel = ""
} else {
  $resolvedChannel = "pc-" + ([guid]::NewGuid().ToString("N").Substring(0, 12))
}
if ($resolvedChannel -and ($resolvedChannel -notmatch '^[A-Za-z0-9._-]{1,64}$')) {
  Fail "ChannelId must be 1-64 chars of letters, digits, dot, underscore or dash."
}
$cfg = @{
  relayUrl = $RelayUrl.Trim().TrimEnd("/")
  bridgeToken = $BridgeToken
  channelId = $resolvedChannel
  workspace = $Workspace
  dshInstallDir = $DshInstallDir
  approvalTimeoutSec = 120
  questionTimeoutSec = 180
  lowBalanceCny = 5
  balanceCheckMin = 30
}
[System.IO.File]::WriteAllText($cfgFile, ($cfg | ConvertTo-Json), (New-Object System.Text.UTF8Encoding($false)))
try { icacls $cfgFile /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null } catch { }

# Use installed runtime path for launchers; fall back to the runtime used at install time.
$installedNode = Join-Path $InstallDir "runtime\node.exe"
if (-not (Test-Path -LiteralPath $installedNode)) { $installedNode = $nodeExe }
$watchdogMjs = Join-Path $InstallDir "watchdog.mjs"
$cliMjs = Join-Path $InstallDir "cli.mjs"
$watchdogVbs = Join-Path $InstallDir "watchdog.vbs"
$pairUiVbs = Join-Path $InstallDir "pair-ui.vbs"

$watchdogVbsText = @'
Set sh = CreateObject("WScript.Shell")
sh.Run Chr(34) & "__NODE__" & Chr(34) & " " & Chr(34) & "__SCRIPT__" & Chr(34), 0, False
'@.Replace("__NODE__", $installedNode).Replace("__SCRIPT__", $watchdogMjs)
Set-Content -LiteralPath $watchdogVbs -Value $watchdogVbsText -Encoding ASCII

$pairUiVbsText = @'
Set sh = CreateObject("WScript.Shell")
sh.Run Chr(34) & "__NODE__" & Chr(34) & " " & Chr(34) & "__WATCHDOG__" & Chr(34), 0, False
WScript.Sleep 300
sh.Run Chr(34) & "__NODE__" & Chr(34) & " " & Chr(34) & "__SCRIPT__" & Chr(34) & " pair-ui", 0, False
'@.Replace("__NODE__", $installedNode).Replace("__WATCHDOG__", $watchdogMjs).Replace("__SCRIPT__", $cliMjs)
Set-Content -LiteralPath $pairUiVbs -Value $pairUiVbsText -Encoding ASCII

# Desktop shortcut for one-click pairing helper (works without opening a console).
if (-not $NoShortcut) {
  try {
    $desktop = [Environment]::GetFolderPath("Desktop")
    $shell = New-Object -ComObject WScript.Shell
    $lnkPath = Join-Path $desktop "ZhongDsh Pair Helper.lnk"
    $legacyBridgeLnk = Join-Path $desktop "启动掌中DSH桥.lnk"
    if (Test-Path -LiteralPath $legacyBridgeLnk) { Remove-Item -LiteralPath $legacyBridgeLnk -Force -ErrorAction SilentlyContinue }
    $lnk = $shell.CreateShortcut($lnkPath)
    $lnk.TargetPath = Join-Path $env:SystemRoot "System32\wscript.exe"
    $lnk.Arguments = '"' + $pairUiVbs + '"'
    $lnk.WorkingDirectory = $InstallDir
    $lnk.IconLocation = "$installedNode,0"
    $lnk.Description = "ZhongDsh 配对助手（同时启动本机桥；每台电脑独立通道，手机可同时保存并切换多台电脑）"
    $lnk.Save()
  } catch {
    Write-Host "[zhongdsh] WARNING: could not create desktop shortcut: $($_.Exception.Message)" -ForegroundColor Yellow
  }
}

$runKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
if (-not $NoStartup) {
  $runValue = 'wscript.exe "' + $watchdogVbs + '"'
  New-Item -Path $runKey -Force | Out-Null
  Set-ItemProperty -Path $runKey -Name "ZhongDsh-Bridge" -Value $runValue
}

Write-Host "[zhongdsh] Bridge installed to $InstallDir"
Write-Host "[zhongdsh] Config written to $cfgFile"
$channelLabel = "legacy-default"
if ($resolvedChannel) { $channelLabel = $resolvedChannel }
Write-Host "[zhongdsh] Channel: $channelLabel"
Write-Host "[zhongdsh] DSH install dir: $DshInstallDir"
if (-not $NoStart) {
  Write-Host "[zhongdsh] Starting bridge via hidden watchdog..."
  Start-Process -FilePath (Join-Path $env:SystemRoot "System32\wscript.exe") -ArgumentList @("`"$watchdogVbs`"") -WindowStyle Hidden
  Start-Sleep -Milliseconds 800
}
if (-not $NoBrowser) {
  Start-Process -FilePath (Join-Path $env:SystemRoot "System32\wscript.exe") -ArgumentList @("`"$pairUiVbs`"") -WindowStyle Hidden
  Write-Host "[zhongdsh] Pair Helper will open in your browser. If it does not, run the desktop shortcut 'ZhongDsh Pair Helper'."
} else {
  Write-Host "[zhongdsh] Pair Helper shortcut created. Run 'cli.mjs pair-ui' or the desktop shortcut to open the guide."
}
Write-Host "[zhongdsh] Note: DeepSeek Harness must be installed and logged in on this PC."