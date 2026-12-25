param([switch]$Offline)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$files = @(
    'compose.yaml', 'EXPERT.md', 'start-demo.cmd', 'tools/check-stand.mjs',
    'backend/.dockerignore', 'backend/Dockerfile', 'backend/server.mjs', 'backend/sqlite-demo.mjs',
    'backend/admission.mjs','backend/limits.mjs','backend/media.mjs','backend/check_media.py','backend/storage.mjs',
    'backend/mail.mjs', 'backend/python.mjs', 'backend/recommendations.mjs',
    'backend/meetings.mjs', 'backend/venue-routing.mjs',
    'backend/program.mjs', 'backend/push.mjs', 'backend/demo/push.mjs',
    'backend/fixtures/recommendation-profiles.json',
    'backend/demo/stand.mjs', 'backend/demo/health.mjs',
    'backend/demo/index.html', 'backend/demo/admin.js', 'backend/demo/admin.css',
    'app/build/outputs/apk/expert/app-expert.apk'
)
foreach ($file in $files) {
    if (-not (Test-Path -LiteralPath (Join-Path $root $file) -PathType Leaf)) {
        throw "Missing $file. Build :app:assembleExpert first."
    }
}
Add-Type -AssemblyName System.IO.Compression.FileSystem
$out = Join-Path $root 'build'
New-Item -ItemType Directory -Path $out -Force | Out-Null
$name = 'Sirius-Expert.zip'
if ($Offline) {
    $name = 'Sirius-Expert-Offline-x64.zip'
    $images = @('sirius-expert-api:latest', 'axllent/mailpit:v1.35.1')
    foreach ($image in $images) {
        $platform = docker image inspect --format '{{.Os}}/{{.Architecture}}' $image
        if ($LASTEXITCODE -or $platform -ne 'linux/amd64') { throw "Expected linux/amd64 image $image" }
    }
    $tar = Join-Path $out 'stand-images.tar'
    docker image save -o $tar @images
    if ($LASTEXITCODE) { throw 'Image export failed' }
}
$temp = Join-Path $out ("stand-" + [guid]::NewGuid().ToString('N') + ".zip")
$zip = [IO.Compression.ZipFile]::Open($temp, 'Create')
try {
    foreach ($file in $files) {
        $entry = if ($file.EndsWith('.apk')) { 'Sirius-Expert.apk' } else { $file }
        [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, (Join-Path $root $file), $entry) | Out-Null
    }
    if ($Offline) {
        [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $tar, 'stand-images.tar') | Out-Null
    }
} finally {
    $zip.Dispose()
}
Move-Item -LiteralPath $temp -Destination (Join-Path $out $name) -Force
Get-Item (Join-Path $out $name) | Select-Object FullName,Length
