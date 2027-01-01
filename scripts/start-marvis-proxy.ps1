# start-marvis-proxy.ps1 - restart the official Marvis desktop client.
#
# Default: start it with proxy environment variables + Electron proxy flags so
#          MarvisHost/MarvisAgent traffic can be captured by mitmdump.
# -Normal:  restart it normally (no proxy), used to restore the client after capture.
#
# WARNING: stops the running Marvis / MarvisHost / MarvisAgent / MarvisSvr
#          processes. Login state and conversation history persist on disk.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-marvis-proxy.ps1 -ProxyPort 8888
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-marvis-proxy.ps1 -Normal

[CmdletBinding()]
param(
    [int]$ProxyPort = 8888,
    [string]$Exe = "",
    [switch]$Normal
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

$stopNames = @("Marvis", "MarvisHost", "MarvisAgent", "MarvisSvr", "sandbox_launcher", "MarvisEngine", "MarvisMCP", "MarvisDlSvr")
$running = @(Get-Process -Name $stopNames -ErrorAction SilentlyContinue)
if ($running.Count -gt 0) {
    Write-Host ("stopping Marvis processes: " + (($running | ForEach-Object { "$($_.Name)#$($_.Id)" }) -join ", "))
    $running | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
    $left = @(Get-Process -Name $stopNames -ErrorAction SilentlyContinue)
    if ($left.Count -gt 0) {
        Start-Sleep -Seconds 2
        $left | Stop-Process -Force -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 1
    }
}

[string[]]$arguments = @()
if (-not $Normal) {
    $cert = Join-Path $env:USERPROFILE ".mitmproxy\mitmproxy-ca-cert.pem"
    $env:HTTP_PROXY = "http://127.0.0.1:$ProxyPort"
    $env:HTTPS_PROXY = "http://127.0.0.1:$ProxyPort"
    $env:ALL_PROXY = "http://127.0.0.1:$ProxyPort"
    $env:NO_PROXY = "127.0.0.1,localhost,::1"
    $env:REQUESTS_CA_BUNDLE = $cert
    $env:SSL_CERT_FILE = $cert
    $env:CURL_CA_BUNDLE = $cert
    $env:NODE_EXTRA_CA_CERTS = $cert
    $arguments = @(
        "--proxy-server=http://127.0.0.1:$ProxyPort",
        "--ignore-certificate-errors",
        "--proxy-bypass-list=127.0.0.1;localhost;[::1]"
    )
}

Write-Host ("starting: " + $Exe + " " + ($arguments -join " "))
if ($arguments.Count -gt 0) {
    Start-Process -FilePath $Exe -ArgumentList $arguments | Out-Null
} else {
    Start-Process -FilePath $Exe | Out-Null
}

$deadline = (Get-Date).AddSeconds(45)
$ready = $false
while ((Get-Date) -lt $deadline) {
    $listen = @(Get-NetTCPConnection -LocalPort 10123 -State Listen -ErrorAction SilentlyContinue)
    if ($listen.Count -gt 0) { $ready = $true; break }
    Start-Sleep -Milliseconds 500
}
if (-not $ready) {
    throw "Marvis gateway port 10123 did not start listening within 45s"
}
Write-Host "Marvis gateway listening on 10123."
