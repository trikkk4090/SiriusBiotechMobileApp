param([switch]$Synthetic)
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
$compose = @('compose', '-f', 'compose.main.yaml')
$dir = 'server-config'
if ($Synthetic) {
    $dir = 'server-config/synthetic'
    $compose += @('-f','compose.synthetic.yaml','--profile','synthetic','-p','sirius-review-ai')
}
New-Item -ItemType Directory -Force "$dir/public" | Out-Null
if (!$Synthetic -and
    !(Test-Path 'server-config/public/server.env') -and !(Test-Path 'server-config/server.env')) {
    throw 'Configure SMTP first, or run start-synthetic.cmd for @example.test only.'
}
$names = @("$dir/postgres-owner", "$dir/postgres-password")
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
if (!$Synthetic -and (Test-Path 'server-config/server.env') -and !(Test-Path 'server-config/public/server.env')) {
    Copy-Item -LiteralPath 'server-config/server.env' -Destination 'server-config/public/server.env'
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
if ($health.mail -eq 'mailpit') {
    $mail = if ($env:SIRIUS_MAIN_MAIL_PORT) { $env:SIRIUS_MAIN_MAIL_PORT } else { '8026' }
    Write-Output "Local inbox http://localhost:$mail"
}
