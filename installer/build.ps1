# Build the Windows Inno Setup installer for Audiobooks.
#
# Downloads and verifies the pinned uv Windows x64 archive, stages server, web,
# uv.exe and LICENSE into installer\build\app\, reads the package version from
# src\server\pyproject.toml, and runs ISCC.exe to produce
# installer\dist\audiobook-setup-<version>.exe.
#
# Usage (on Windows; to move to another uv release, pass -UvVersion and its -UvSha256):
#   powershell -NoProfile -ExecutionPolicy Bypass -File installer\build.ps1
param(
    [string]$UvVersion = "0.14.0",
    [string]$UvAsset = "uv-x86_64-pc-windows-msvc.zip",
    [string]$UvSha256 = "4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f"
)
$ErrorActionPreference = "Stop"

$UvUrl = "https://github.com/astral-sh/uv/releases/download/$UvVersion/$UvAsset"

$expectedSha256 = $UvSha256.Trim()
if ($expectedSha256 -eq "PUT-SHA256-HERE" -or $expectedSha256 -notmatch '^[0-9a-fA-F]{64}$') {
    throw "Refusing to build with placeholder or invalid `$UvSha256 ('$UvSha256'). Set `$UvSha256 in installer\build.ps1 (or pass -UvSha256) to the 64-character SHA-256 checksum for $UvUrl."
}

function Copy-FilteredTree {
    param(
        [Parameter(Mandatory = $true)][string]$Source,
        [Parameter(Mandatory = $true)][string]$Destination,
        [string[]]$ExcludeDirs = @(),
        [string[]]$ExcludeFiles = @()
    )
    if (-not (Test-Path -LiteralPath $Source -PathType Container)) {
        throw "Source directory not found: $Source"
    }
    New-Item -ItemType Directory -Path $Destination -Force | Out-Null

    foreach ($item in (Get-ChildItem -LiteralPath $Source -Force)) {
        if ($item.PSIsContainer) {
            $skipDir = $false
            foreach ($dirName in $ExcludeDirs) {
                if ($item.Name -ieq $dirName) {
                    $skipDir = $true
                    break
                }
            }
            if ($skipDir) { continue }
            Copy-FilteredTree -Source $item.FullName `
                -Destination (Join-Path $Destination $item.Name) `
                -ExcludeDirs $ExcludeDirs -ExcludeFiles $ExcludeFiles
        } else {
            $skipFile = $false
            foreach ($pattern in $ExcludeFiles) {
                if ($item.Name -like $pattern) {
                    $skipFile = $true
                    break
                }
            }
            if ($skipFile) { continue }
            Copy-Item -LiteralPath $item.FullName `
                -Destination (Join-Path $Destination $item.Name) -Force
        }
    }
}

function Get-ProjectVersion {
    param([Parameter(Mandatory = $true)][string]$PyprojectPath)
    if (-not (Test-Path -LiteralPath $PyprojectPath -PathType Leaf)) {
        throw "pyproject.toml not found at $PyprojectPath"
    }
    $inProject = $false
    foreach ($line in (Get-Content -LiteralPath $PyprojectPath -Encoding UTF8)) {
        if ($line -match '^\s*\[([^\]]+)\]\s*(?:#.*)?$') {
            $inProject = ($Matches[1].Trim() -eq "project")
            continue
        }
        if ($inProject -and $line -match '^\s*version\s*=\s*"([^"]+)"\s*(?:#.*)?$') {
            $ver = $Matches[1].Trim()
            if ($ver -match '^[0-9A-Za-z.\-+]+$') {
                return $ver
            }
            throw "Invalid version '$ver' in $PyprojectPath"
        }
    }
    throw "Could not find [project] version in $PyprojectPath"
}

function Find-Iscc {
    $candidates = @()
    if (${env:ProgramFiles(x86)}) {
        $candidates += (Join-Path ${env:ProgramFiles(x86)} "Inno Setup 6\ISCC.exe")
    }
    if ($env:ProgramFiles) {
        $candidates += (Join-Path $env:ProgramFiles "Inno Setup 6\ISCC.exe")
    }
    if ($env:LOCALAPPDATA) {
        $candidates += (Join-Path $env:LOCALAPPDATA "Programs\Inno Setup 6\ISCC.exe")
    }
    foreach ($path in $candidates) {
        if (Test-Path -LiteralPath $path -PathType Leaf) {
            return $path
        }
    }
    $cmd = Get-Command -Name "ISCC.exe" -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($cmd) {
        return $cmd.Source
    }
    throw "ISCC.exe not found. Install Inno Setup 6 in '${env:ProgramFiles(x86)}\Inno Setup 6'."
}

$installerDir = $PSScriptRoot
$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $installerDir ".."))
$buildDir = Join-Path $installerDir "build"
$stageApp = Join-Path $buildDir "app"
$extractDir = Join-Path $buildDir "uv-extract"
$distDir = Join-Path $installerDir "dist"
$issPath = Join-Path $installerDir "audiobook.iss"
$pyprojectPath = Join-Path (Join-Path (Join-Path $repoRoot "src") "server") "pyproject.toml"

$appVersion = Get-ProjectVersion -PyprojectPath $pyprojectPath
Write-Output "Building Audiobooks installer v$appVersion..."

New-Item -ItemType Directory -Path $buildDir -Force | Out-Null
$zipPath = Join-Path $buildDir $UvAsset

if ((Test-Path -LiteralPath $zipPath -PathType Leaf) -and
    ((Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash -ine $expectedSha256)) {
    Remove-Item -LiteralPath $zipPath -Force
}

if (-not (Test-Path -LiteralPath $zipPath -PathType Leaf)) {
    Write-Output "Downloading $UvUrl..."
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $prevProgress = $ProgressPreference
    try {
        $ProgressPreference = "SilentlyContinue"
        Invoke-WebRequest -Uri $UvUrl -OutFile $zipPath -UseBasicParsing
    } finally {
        $ProgressPreference = $prevProgress
    }
}

$actualSha256 = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash
if ($actualSha256 -ine $expectedSha256) {
    Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
    throw "SHA-256 mismatch for ${UvAsset}: expected $expectedSha256, got $actualSha256"
}
Write-Output "Verified $UvAsset SHA-256: $($actualSha256.ToLowerInvariant())"

if (Test-Path -LiteralPath $stageApp) {
    Remove-Item -LiteralPath $stageApp -Recurse -Force
}
if (Test-Path -LiteralPath $extractDir) {
    Remove-Item -LiteralPath $extractDir -Recurse -Force
}
New-Item -ItemType Directory -Path $stageApp -Force | Out-Null

Expand-Archive -LiteralPath $zipPath -DestinationPath $extractDir -Force
$extractedUv = Get-ChildItem -LiteralPath $extractDir -Filter "uv.exe" -File -Recurse |
    Select-Object -First 1
if (-not $extractedUv) {
    throw "uv.exe was not found inside $zipPath"
}
Copy-Item -LiteralPath $extractedUv.FullName -Destination (Join-Path $stageApp "uv.exe") -Force
Remove-Item -LiteralPath $extractDir -Recurse -Force

Write-Output "Staging server and web files into $stageApp..."
Copy-FilteredTree -Source (Join-Path (Join-Path $repoRoot "src") "server") `
    -Destination (Join-Path $stageApp "server") `
    -ExcludeDirs @(".venv", "__pycache__", ".pytest_cache", "tests", ".mypy_cache", ".ruff_cache") `
    -ExcludeFiles @("*.pyc", "*.pyo")

Copy-FilteredTree -Source (Join-Path (Join-Path $repoRoot "src") "web") `
    -Destination (Join-Path $stageApp "web") `
    -ExcludeDirs @("__pycache__") `
    -ExcludeFiles @(".DS_Store", "*.test.mjs")

$licenseCandidates = @(
    (Join-Path $repoRoot "LICENSE"),
    (Join-Path (Join-Path $repoRoot "public") "LICENSE")
)
$licenseSrc = $licenseCandidates |
    Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |
    Select-Object -First 1
if (-not $licenseSrc) {
    throw "LICENSE file not found at LICENSE or public\LICENSE"
}
Copy-Item -LiteralPath $licenseSrc -Destination (Join-Path $stageApp "LICENSE") -Force
# uv.exe is passed on under its MIT licence, which asks for its text to come along.
Copy-Item -LiteralPath (Join-Path $installerDir "uv-LICENSE.txt") -Destination $stageApp -Force

$isccExe = Find-Iscc
New-Item -ItemType Directory -Path $distDir -Force | Out-Null

Write-Output "Running Inno Setup compiler ($isccExe)..."
$global:LASTEXITCODE = 0
& $isccExe "/DAppVersion=$appVersion" "/O$distDir" $issPath
if ($LASTEXITCODE -ne 0) {
    throw "ISCC.exe failed with exit code $LASTEXITCODE"
}

$outputExe = Join-Path $distDir "audiobook-setup-$appVersion.exe"
if (-not (Test-Path -LiteralPath $outputExe -PathType Leaf)) {
    throw "ISCC.exe finished, but expected installer was not found at $outputExe"
}
Write-Output "Installer built: $outputExe"
