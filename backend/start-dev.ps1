$ErrorActionPreference = 'Stop'
$env:NODE_ENV = 'development'
$env:HOST = '0.0.0.0'
$env:PORT = '8080'
$env:ALLOW_ANY_EMAIL = 'true'
$env:EXPOSE_DEV_CODES = 'true'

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

& $nodeExecutable "$PSScriptRoot\server.mjs"
if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
}