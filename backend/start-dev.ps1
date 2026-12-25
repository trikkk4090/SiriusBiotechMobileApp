param([switch]$ConnectContentPanel)

$ErrorActionPreference = 'Stop'
$env:NODE_ENV = 'development'
if (-not $env:HOST) { $env:HOST = '127.0.0.1' }
if (-not $env:PORT) { $env:PORT = '8080' }
$env:ALLOW_ANY_EMAIL = 'false'

$nodeCommand = Get-Command node -CommandType Application -ErrorAction SilentlyContinue
if ($nodeCommand) {
    $nodeExecutable = $nodeCommand.Source
} else {
    $codexNode = Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'
    if (Test-Path -LiteralPath $codexNode) {
        $nodeExecutable = $codexNode
    } else {
        throw 'Node.js 24 or newer was not found. Install it from https://nodejs.org/ and reopen PowerShell.'
    }
}

$previousPanelUrl = $env:SIRIUS_CONTENT_BASE_URL
$previousPanelCode = $env:SIRIUS_CONTENT_ADMIN_CODE
try {
    if (-not $ConnectContentPanel) {
        & "$PSScriptRoot\content-panel.ps1"
    }
    $hasPanelUrl = -not [string]::IsNullOrWhiteSpace($env:SIRIUS_CONTENT_BASE_URL)
    $hasPanelCode = -not [string]::IsNullOrWhiteSpace($env:SIRIUS_CONTENT_ADMIN_CODE)
    if ($ConnectContentPanel -or ($hasPanelUrl -and $hasPanelCode)) {
        $panelUrl = $env:SIRIUS_CONTENT_BASE_URL
        if (-not $hasPanelUrl) {
            $panelUrl = Read-Host 'Organizer panel base URL (HTTPS)'
        }

        $uri = $null
        if ([string]::IsNullOrWhiteSpace($panelUrl) -or
            -not [uri]::TryCreate($panelUrl.Trim(), [UriKind]::Absolute, [ref]$uri) -or
            -not $uri.Host -or $uri.UserInfo -or $uri.Query -or $uri.Fragment -or
            ($uri.Scheme -ne 'https' -and
                -not ($uri.Scheme -eq 'http' -and $uri.Host -in @('127.0.0.1', '[::1]')))) {
            throw 'Enter a valid HTTPS base URL for the organizer panel, or start without -ConnectContentPanel for local development.'
        }
        $env:SIRIUS_CONTENT_BASE_URL = $panelUrl.Trim()

        if (-not $hasPanelCode) {
            $code = Read-Host 'Read-only organizer code' -AsSecureString
            try {
                if ($code.Length -eq 0) { throw 'Enter a read-only organizer code or start without -ConnectContentPanel.' }
                $env:SIRIUS_CONTENT_ADMIN_CODE = [System.Net.NetworkCredential]::new('', $code).Password
            } finally {
                $code.Dispose()
            }
        }
    } else {
        if ($hasPanelCode) {
            Write-Warning 'Organizer panel URL is missing. Starting the local backend. Use -ConnectContentPanel to enter the URL.'
        }
        $env:SIRIUS_CONTENT_ADMIN_CODE = $null
    }

    & $nodeExecutable "--env-file-if-exists=$PSScriptRoot\.env" --watch "$PSScriptRoot\pg\api.mjs"
} finally {
    $env:SIRIUS_CONTENT_BASE_URL = $previousPanelUrl
    $env:SIRIUS_CONTENT_ADMIN_CODE = $previousPanelCode
}
if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
}
