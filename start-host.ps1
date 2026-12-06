$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-Location $PSScriptRoot

Write-Host "=== StudyCast — Host Launcher ===" -ForegroundColor Cyan

# 1. Check Node.js
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    Write-Host "ERROR: Node.js is not installed or not in PATH." -ForegroundColor Red
    Write-Host "Install Node.js LTS from https://nodejs.org/ and re-run this script."
    exit 1
}
Write-Host "[OK] Node.js: $(node -v)" -ForegroundColor Green

# 2. Install npm dependencies if needed
if (-not (Test-Path (Join-Path $PSScriptRoot 'node_modules'))) {
    Write-Host "Installing Node dependencies (express, ws)..." -ForegroundColor Yellow
    & npm.cmd install --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) {
        Write-Host "ERROR: npm install failed." -ForegroundColor Red
        exit 1
    }
}

# 3. Check cloudflared (install via winget if missing)
function Find-Cloudflared {
    $cmd = Get-Command cloudflared -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $candidates = @(
        "$env:ProgramFiles\cloudflared\cloudflared.exe",
        "${env:ProgramFiles(x86)}\cloudflared\cloudflared.exe",
        "$env:LOCALAPPDATA\Microsoft\WinGet\Links\cloudflared.exe"
    )
    foreach ($p in $candidates) {
        if (Test-Path $p) { return $p }
    }
    return $null
}

$cloudflaredExe = Find-Cloudflared
if (-not $cloudflaredExe) {
    Write-Host "cloudflared not found. Installing via winget..." -ForegroundColor Yellow
    $wingetCmd = Get-Command winget -ErrorAction SilentlyContinue
    if (-not $wingetCmd) {
        Write-Host "ERROR: winget is not available. Please install cloudflared manually from https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/" -ForegroundColor Red
        exit 1
    }
    winget install --id Cloudflare.cloudflared --accept-package-agreements --accept-source-agreements
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path", "User")
    $cloudflaredExe = Find-Cloudflared
    if (-not $cloudflaredExe) {
        Write-Host "ERROR: cloudflared was installed but not found in PATH. Restart your terminal and try again." -ForegroundColor Red
        exit 1
    }
}
Write-Host "[OK] cloudflared: $cloudflaredExe" -ForegroundColor Green

# 4. Stop any stale server.js holding port 8080, then start fresh relay server
$existingListeners = Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue
if ($existingListeners) {
    foreach ($conn in $existingListeners) {
        $proc = Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue
        if ($proc -and $proc.ProcessName -eq 'node') {
            Write-Host "Stopping stale Node relay on port 8080 (PID $($proc.Id))..." -ForegroundColor Yellow
            Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
            Start-Sleep -Milliseconds 300
        }
    }
}

Write-Host "Starting local relay server on http://127.0.0.1:8080 ..." -ForegroundColor Cyan
$serverProc = Start-Process -FilePath $nodeCmd.Source -ArgumentList 'server.js' -WorkingDirectory $PSScriptRoot -PassThru -WindowStyle Hidden

try {
    $ready = $false
    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Milliseconds 250
        if ($serverProc.HasExited) {
            Write-Host "ERROR: server.js exited unexpectedly (port 8080 may be in use by another app)." -ForegroundColor Red
            exit 1
        }
        try {
            $resp = Invoke-WebRequest -Uri 'http://127.0.0.1:8080/health' -UseBasicParsing -TimeoutSec 2
            if ($resp.StatusCode -eq 200) { $ready = $true; break }
        } catch { }
    }
    if (-not $ready) {
        Write-Host "ERROR: Local relay server failed to start on 127.0.0.1:8080." -ForegroundColor Red
        exit 1
    }
    Write-Host "[OK] Relay server running (PID $($serverProc.Id))." -ForegroundColor Green
    Write-Host ""
    Write-Host "Starting cloudflared Quick Tunnel (no account required)..." -ForegroundColor Cyan
    Write-Host "Copy the https://*.trycloudflare.com URL below and send it to your guest!" -ForegroundColor Yellow
    Write-Host "Press Ctrl+C to stop both the tunnel and the local relay server." -ForegroundColor DarkGray
    Write-Host ""

    & $cloudflaredExe tunnel --url http://127.0.0.1:8080
    $cfExit = $LASTEXITCODE

    if ($cfExit -ne 0) {
        Write-Host ""
        Write-Host "cloudflared exited with code $cfExit (likely 429 rate limit on trycloudflare.com)." -ForegroundColor Yellow
        $sshCmd = Get-Command ssh -ErrorAction SilentlyContinue
        if ($sshCmd) {
            Write-Host "Falling back to free localhost.run SSH tunnel (no account/card required)..." -ForegroundColor Cyan
            Write-Host "Copy the https://*.lhr.life URL printed below and send it to your guest!" -ForegroundColor Yellow
            Write-Host ""
            & $sshCmd.Source -o StrictHostKeyChecking=no -o ServerAliveInterval=30 -R 80:127.0.0.1:8080 nokey@localhost.run
        } else {
            Write-Host "Wait 1-2 minutes and re-run start-host.ps1, or install OpenSSH Client." -ForegroundColor Red
        }
    }
}
finally {
    if ($serverProc -and -not $serverProc.HasExited) {
        Write-Host "`nStopping local relay server (PID $($serverProc.Id))..." -ForegroundColor Yellow
        Stop-Process -Id $serverProc.Id -Force -ErrorAction SilentlyContinue
    }
}
