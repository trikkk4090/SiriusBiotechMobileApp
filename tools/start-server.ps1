$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
$compose = @('compose', '-f', 'compose.main.yaml')
$oldCode = $env:SIRIUS_CONTENT_ADMIN_CODE
$oldPanel = $env:SIRIUS_CONTENT_BASE_URL

function Start-GmailUplink {
    $python = Join-Path $PWD 'backend\.venv\Scripts\python.exe'
    if (-not (Test-Path -LiteralPath $python)) {
        Write-Warning 'Gmail uplink needs backend/.venv. Using direct SMTP.'
        return
    }
    if (Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 14650 -State Listen -ErrorAction SilentlyContinue) {
        return
    }
    $adapter = Get-NetIPConfiguration |
        Where-Object { $_.IPv4DefaultGateway -and $_.NetAdapter.HardwareInterface } |
        Sort-Object { $_.NetIPv4Interface.InterfaceMetric } |
        Select-Object -First 1
    if (-not $adapter) {
        Write-Warning 'No physical network with an IPv4 gateway. Using direct SMTP.'
        return
    }
    $uplink = Start-Process -FilePath $python -WindowStyle Hidden -PassThru -WorkingDirectory $PWD `
        -ArgumentList @('tools/smtp-uplink.py', '--interface', $adapter.InterfaceIndex)
    Start-Sleep -Milliseconds 500
    if ($uplink.HasExited) { Write-Warning 'Gmail uplink failed to start. Using direct SMTP.' }
}

try {
    New-Item -ItemType Directory -Force 'server-config/public' | Out-Null
    $names = @('server-config/postgres-owner', 'server-config/postgres-password')
    if (-not ((Test-Path $names[0]) -and (Test-Path $names[1]))) {
        # Compose can select a different project through the environment or .env.
        $config = docker @compose config --format json | ConvertFrom-Json
        $volume = $config.volumes.'postgres-data'.name
        if ($LASTEXITCODE -or !$volume) { throw 'Cannot determine the PostgreSQL volume.' }
        $volumes = docker volume ls --format '{{.Name}}'
        if ($LASTEXITCODE -or ($volumes -contains $volume) -or (Test-Path $names[0]) -or (Test-Path $names[1])) {
            throw 'PostgreSQL credentials missing. Restore the two original server-config files.'
        }
        $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
        try {
            foreach ($path in $names) {
                $bytes = New-Object byte[] 32
                $rng.GetBytes($bytes)
                $value = [BitConverter]::ToString($bytes).Replace('-', '')
                [IO.File]::WriteAllText((Join-Path $PWD $path), $value)
            }
        } finally { $rng.Dispose() }
    }
    if ((Test-Path 'server-config/server.env') -and !(Test-Path 'server-config/public/server.env')) {
        Copy-Item -LiteralPath 'server-config/server.env' -Destination 'server-config/public/server.env'
    }
    if (Test-Path -LiteralPath 'backend/data/panel-code.dpapi') {
        if (-not (Test-Path -LiteralPath 'backend/.env')) { throw 'Missing backend/.env for the private installation.' }
        # Only the DPAPI value tied to this Windows user and organizer belongs here.
        $env:SIRIUS_CONTENT_ADMIN_CODE = $null
        $env:SIRIUS_CONTENT_BASE_URL = $null
        if (Select-String -Quiet -LiteralPath 'backend/.env' -Pattern '^\s*SMTP_HOST\s*=\s*["'']?smtp\.gmail\.com["'']?\s*(#.*)?$') {
            try { Start-GmailUplink } catch { Write-Warning "Gmail uplink unavailable. $_" }
        }
        & .\backend\content-panel.ps1
        if (-not $env:SIRIUS_CONTENT_ADMIN_CODE) { throw 'Panel code unavailable.' }
        $compose += @('-f', 'compose.windows.yaml')
    }
    if (Test-Path -LiteralPath 'main-images.tar') {
        docker image load -i main-images.tar
        if ($LASTEXITCODE) { throw 'Unable to load offline images.' }
        $options = @('--no-build', '--pull', 'never')
    } else {
        $options = @('--build')
    }
    docker @compose up @options -d --wait --wait-timeout 320
    if ($LASTEXITCODE) {
        docker @compose logs --tail 20 api
        throw 'API or SiriusAI did not become ready.'
    }
    $port = if ($env:SIRIUS_MAIN_PORT) { $env:SIRIUS_MAIN_PORT } else { '8080' }
    Write-Output "API         http://localhost:$port/health"
    Write-Output "Emulator    10.0.2.2:$port"
    Write-Output "USB         adb reverse tcp:$port tcp:$port"
    $health = Invoke-RestMethod "http://127.0.0.1:$port/health" -TimeoutSec 10
    $admin = if ($env:SIRIUS_MAIN_ADMIN_PORT) { $env:SIRIUS_MAIN_ADMIN_PORT } else { '8082' }
    Write-Output "Admission   http://localhost:$admin"
    Write-Output 'Local admin key: docker compose -f compose.main.yaml exec api cat /app/data/admin-key'
    if ($health.mail -eq 'mailpit') {
        $mail = if ($env:SIRIUS_MAIN_MAIL_PORT) { $env:SIRIUS_MAIN_MAIL_PORT } else { '8026' }
        Write-Output "Local inbox http://localhost:$mail"
    }
} finally {
    $env:SIRIUS_CONTENT_ADMIN_CODE = $oldCode
    $env:SIRIUS_CONTENT_BASE_URL = $oldPanel
}
