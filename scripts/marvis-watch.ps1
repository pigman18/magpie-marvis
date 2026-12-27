# marvis-watch.ps1 - watch Marvis.exe processes, windows and TCP endpoints.
#
# Usage (PowerShell, no admin normally required for your own processes):
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\marvis-watch.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\marvis-watch.ps1 -DurationSeconds 300
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\marvis-watch.ps1 -ResolveDns -LogPath .\marvis-watch.jsonl
#
# Why: the Marvis client now opens an in-app login popup instead of the system browser.
# This script records which Marvis.exe process owns which window/connection, so a login
# attempt can be correlated with the hosts and endpoints it contacts. It does not decrypt
# HTTPS or modify the client; for URL/JSON-level capture use marvis-cdp-capture.mjs with
# a Marvis instance started with --remote-debugging-port=9222.
#
# JSONL fields: ts, kind, pid, role, name, window, remote, remotePort, state, md5, version
# Press Ctrl+C to stop. Output defaults to %TEMP%\marvis-watch\marvis-watch-<time>.jsonl.

[CmdletBinding()]
param(
    [int]$IntervalMs = 1000,
    [int]$DurationSeconds = 0,
    [string]$LogPath = "",
    [switch]$ResolveDns
)

$ErrorActionPreference = "SilentlyContinue"

if ([string]::IsNullOrWhiteSpace($LogPath)) {
    $dir = Join-Path $env:TEMP ("marvis-watch")
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    $LogPath = Join-Path $dir ("marvis-watch-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".jsonl")
} else {
    $parent = Split-Path -Parent $LogPath
    if ($parent) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
}

function Write-Record {
    param([hashtable]$Record)
    $row = [ordered]@{ ts = (Get-Date).ToString("o") }
    foreach ($key in $Record.Keys) { $row[$key] = $Record[$key] }
    $line = ($row | ConvertTo-Json -Compress -Depth 6) + [Environment]::NewLine
    [System.IO.File]::AppendAllText($LogPath, $line, (New-Object System.Text.UTF8Encoding($false)))
}

function Get-Role {
    param([string]$CommandLine)
    if (-not $CommandLine) { return "unknown" }
    if ($CommandLine -match "--type=renderer") { return "renderer" }
    if ($CommandLine -match "--type=gpu-process") { return "gpu" }
    if ($CommandLine -match "--type=utility") { return "utility" }
    if ($CommandLine -match "--type=crashpad-handler") { return "crashpad" }
    return "main"
}

function Get-FileInfo {
    param([string]$Path)
    if (-not $Path) { return $null }
    if ($script:fileInfoCache.ContainsKey($Path)) { return $script:fileInfoCache[$Path] }
    $info = @{ md5 = ""; version = "" }
    try {
        $info.md5 = (Get-FileHash -LiteralPath $Path -Algorithm MD5 -ErrorAction Stop).Hash.ToLowerInvariant()
    } catch {}
    try {
        $info.version = (Get-Item -LiteralPath $Path -ErrorAction Stop).VersionInfo.FileVersion
    } catch {}
    $script:fileInfoCache[$Path] = $info
    return $info
}

function Get-RemoteName {
    param([string]$Address)
    if (-not $ResolveDns -or -not $Address -or $Address -in @("0.0.0.0", "::", "127.0.0.1")) { return $null }
    try { return ([System.Net.Dns]::GetHostEntry($Address)).HostName } catch { return $null }
}

$fileInfoCache = @{}
$seenProcesses = @{}
$seenWindows = @{}
$seenConnections = @{}
$started = Get-Date

Write-Record @{
    kind = "watch_start"
    log = $LogPath
    interval_ms = $IntervalMs
    duration_seconds = $DurationSeconds
    resolve_dns = [bool]$ResolveDns
}

try {
    while ($true) {
        if ($DurationSeconds -gt 0 -and ((Get-Date) - $started).TotalSeconds -ge $DurationSeconds) { break }

        $procs = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='Marvis.exe'" -ErrorAction SilentlyContinue)
        $currentPids = @{}

        foreach ($p in $procs) {
            $pidValue = [int]$p.ProcessId
            $currentPids[$pidValue] = $true
            $role = Get-Role $p.CommandLine
            $fileInfo = Get-FileInfo $p.ExecutablePath
            $exeName = Split-Path -Leaf $p.ExecutablePath

            if (-not $seenProcesses.ContainsKey($pidValue)) {
                $seenProcesses[$pidValue] = $p.CommandLine
                Write-Record @{
                    kind = "process_start"
                    pid = $pidValue
                    parent_pid = [int]$p.ParentProcessId
                    name = $exeName
                    role = $role
                    path = $p.ExecutablePath
                    command_line = $p.CommandLine
                    md5 = $fileInfo.md5
                    version = $fileInfo.version
                }
            }

            $proc = Get-Process -Id $pidValue -ErrorAction SilentlyContinue
            $title = if ($proc) { $proc.MainWindowTitle } else { "" }
            if ($title -and (-not $seenWindows.ContainsKey($pidValue) -or $seenWindows[$pidValue] -ne $title)) {
                $seenWindows[$pidValue] = $title
                Write-Record @{
                    kind = "window"
                    pid = $pidValue
                    role = $role
                    window = $title
                }
            }

            foreach ($c in @(Get-NetTCPConnection -OwningProcess $pidValue -ErrorAction SilentlyContinue)) {
                if (-not $c.RemoteAddress -or $c.RemoteAddress -in @("0.0.0.0", "::")) { continue }
                $key = "{0}|{1}|{2}|{3}" -f $pidValue, $c.LocalPort, $c.RemoteAddress, $c.RemotePort
                if ($seenConnections.ContainsKey($key)) { continue }
                $seenConnections[$key] = $true
                Write-Record @{
                    kind = "connection"
                    pid = $pidValue
                    role = $role
                    state = [string]$c.State
                    local = $c.LocalAddress
                    local_port = [int]$c.LocalPort
                    remote = $c.RemoteAddress
                    remote_port = [int]$c.RemotePort
                    remote_name = Get-RemoteName $c.RemoteAddress
                }
            }
        }

        foreach ($oldPid in @($seenProcesses.Keys)) {
            if (-not $currentPids.ContainsKey([int]$oldPid)) {
                Write-Record @{ kind = "process_exit"; pid = [int]$oldPid }
                $seenProcesses.Remove($oldPid)
                $seenWindows.Remove($oldPid)
            }
        }

        Start-Sleep -Milliseconds ([Math]::Max(200, $IntervalMs))
    }
} finally {
    Write-Record @{ kind = "watch_stop" }
    Write-Host ("log: " + $LogPath)
}
