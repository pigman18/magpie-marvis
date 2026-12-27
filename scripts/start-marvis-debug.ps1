# start-marvis-debug.ps1 - restart Marvis.exe with an Electron remote-debugging port.
#
# Required for marvis-cdp-capture.mjs: the running instance must have been started with
# --remote-debugging-port=<port>. Normal starts do not expose CDP.
#
# WARNING: -Restart stops all running Marvis.exe processes. Save any in-app work first.
# Login state is stored on disk and normally survives the restart.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-marvis-debug.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-marvis-debug.ps1 -Restart -Port 9222
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-marvis-debug.ps1 -Exe "E:\Program Files\Tencent\Marvis\Application\1.60.3800.108\Marvis.exe" -Restart

[CmdletBinding()]
param(
    [int]$Port = 9222,
    [string]$Exe = "",
    [switch]$Restart
)

$ErrorActionPreference = "Stop"

function Find-MarvisExe {
    $running = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='Marvis.exe'" -ErrorAction SilentlyContinue)
    foreach ($p in $running) {
        if ($p.CommandLine -and $p.CommandLine -notmatch "--type=" -and $p.ExecutablePath) {
            return $p.ExecutablePath
        }
    }
    $roots = @(
        "E:\Program Files\Tencent\Marvis",
        "C:\Program Files\Tencent\Marvis",
        "C:\Program Files (x86)\Tencent\Marvis",
        (Join-Path $env:LOCALAPPDATA "Programs\Marvis")
    )
    foreach ($root in $roots) {
        $candidate = Get-ChildItem -LiteralPath (Join-Path $root "Application") -Directory -ErrorAction SilentlyContinue |
            Sort-Object Name -Descending |
            ForEach-Object { Join-Path $_.FullName "Marvis.exe" } |
            Where-Object { Test-Path -LiteralPath $_ } |
            Select-Object -First 1
        if ($candidate) { return $candidate }
    }
    return ""
}

if (-not $Exe) { $Exe = Find-MarvisExe }
if (-not $Exe -or -not (Test-Path -LiteralPath $Exe)) {
    throw "Marvis.exe not found; pass -Exe <path>"
}

$running = @(Get-Process -Name Marvis -ErrorAction SilentlyContinue)
if ($running.Count -gt 0 -and -not $Restart) {
    Write-Host "Marvis is already running. Close it first, or re-run with -Restart."
    Write-Host ("current pids: " + (($running | ForEach-Object { $_.Id }) -join ", "))
    exit 1
}
if ($running.Count -gt 0) {
    Write-Host ("stopping Marvis: " + (($running | ForEach-Object { $_.Id }) -join ", "))
    $running | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
}

$arguments = @("--remote-debugging-port=$Port")
Write-Host ("starting: " + $Exe + " " + ($arguments -join " "))
Start-Process -FilePath $Exe -ArgumentList $arguments | Out-Null

$deadline = (Get-Date).AddSeconds(30)
$version = $null
while ((Get-Date) -lt $deadline) {
    try {
        $version = Invoke-RestMethod -Uri ("http://127.0.0.1:" + $Port + "/json/version") -TimeoutSec 2
        break
    } catch {
        Start-Sleep -Milliseconds 500
    }
}
if (-not $version) {
    throw "Marvis did not open CDP port $Port within 30s"
}
Write-Host ("CDP ready: " + $version.Browser)
Write-Host "Targets:"
Invoke-RestMethod -Uri ("http://127.0.0.1:" + $Port + "/json/list") -TimeoutSec 5 |
    Select-Object type, title, url |
    Format-Table -AutoSize
