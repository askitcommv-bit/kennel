# Builds Kennel and packs this version for release: dist\Kennel-v<version>-windows-x64.zip
# (Kennel.exe and kennel-runner.exe side by side) and its .sha256. Earlier versions stay in dist,
# as with the other askit.fun Windows apps. The zip is what goes on GitHub, and what Kennel's
# updater downloads.
#
# Build from a clean commit: the build label in About carries the commit, marked "-dirty" otherwise.
#
#   powershell -ExecutionPolicy Bypass -File scripts\package.ps1

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$version = (Select-String -Path Cargo.toml -Pattern '^version = "(.+)"' | Select-Object -First 1).Matches[0].Groups[1].Value
if (git status --porcelain --untracked-files=no) { Write-Warning 'Uncommitted changes: the build label will say -dirty.' }

# Its own target folder, so a Kennel running from target\release can't block the build.
$out = 'target\package'
cargo build --release --target-dir $out
if ($LASTEXITCODE -ne 0) { throw 'cargo build failed' }

$name = "Kennel-v$version-windows-x64"
$dist = Join-Path $root 'dist'
$stage = Join-Path $env:TEMP "kennel-package-$version"
Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force $stage, $dist | Out-Null
Copy-Item "$out\release\kennel.exe" (Join-Path $stage 'Kennel.exe')

# kennel-runner.exe: if its code hasn't changed since the previous release, ship that release's
# runner byte for byte. A rebuild differs in its timestamps alone, and a different file would make
# the updater swap the runner for nothing (and manual updaters wonder whether to replace it).
$runnerSources = 'src/bin/kennel-runner.rs', 'src/host.rs', 'src/job.rs'
# Release tags are made on GitHub; fetch them so the previous one is here to compare with.
git fetch --tags --quiet 2>$null
$previous = Get-ChildItem $dist -Filter 'Kennel-v*-windows-x64.zip' |
    ForEach-Object { if ($_.Name -match '^Kennel-v(\d+\.\d+\.\d+)-') { [pscustomobject]@{ Zip = $_.FullName; Version = [version]$Matches[1] } } } |
    Where-Object { $_.Version -lt [version]$version } | Sort-Object Version | Select-Object -Last 1
$reused = $false
if ($previous) {
    git rev-parse -q --verify "refs/tags/v$($previous.Version)" | Out-Null
    $tagged = $LASTEXITCODE -eq 0
    if ($tagged) { git diff --quiet "v$($previous.Version)" HEAD -- $runnerSources }
    if ($tagged -and $LASTEXITCODE -eq 0) {
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $old = [IO.Compression.ZipFile]::OpenRead($previous.Zip)
        try {
            $entry = $old.Entries | Where-Object { $_.Name -eq 'kennel-runner.exe' } | Select-Object -First 1
            if ($entry) {
                [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, (Join-Path $stage 'kennel-runner.exe'))
                $reused = $true
                Write-Host "kennel-runner.exe unchanged since v$($previous.Version): reusing that build."
            }
        } finally { $old.Dispose() }
    }
}
if (-not $reused) {
    Copy-Item "$out\release\kennel-runner.exe" (Join-Path $stage 'kennel-runner.exe')
    Write-Host 'kennel-runner.exe: new build.'
}

$zip = Join-Path $dist "$name.zip"
Remove-Item -Force $zip -ErrorAction SilentlyContinue
Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip -CompressionLevel Optimal
Remove-Item -Recurse -Force $stage

$hash = (Get-FileHash -Algorithm SHA256 $zip).Hash.ToLower()
# The usual "<hash>  <file>" line, readable by sha256sum -c.
[IO.File]::WriteAllText("$zip.sha256", "$hash  $name.zip`n")

Write-Host "Packed $zip"
Write-Host "SHA-256 $hash"
