<#
.SYNOPSIS
    Builds OrbitBrowser.exe (PyInstaller, onedir, windowed) on Windows.

.DESCRIPTION
    - Creates/uses a local venv in packaging\.venv and installs requirements.txt
    - Version: -Version parameter wins; otherwise APP_VERSION is read from
      ..\app\main.py if present; otherwise falls back to 1.0.0
    - Bundles orbit.png / orbit.ico / ad.mp4 / tutorial.mp4 / extensions\
      from ..\app when they exist
    - Output: packaging\dist\OrbitBrowser\OrbitBrowser.exe
    - Optional -Installer also compiles installer.iss with Inno Setup 6 (ISCC)

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\build.ps1
    powershell -ExecutionPolicy Bypass -File .\build.ps1 -Version 1.2.0 -Installer
#>
[CmdletBinding()]
param(
    [string]$Version = "",
    [switch]$Installer,
    [switch]$Clean
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$PackagingDir = $PSScriptRoot
$RootDir      = Split-Path -Parent $PackagingDir
$AppDir       = Join-Path $RootDir "app"
$MainPy       = Join-Path $AppDir "main.py"
$VenvDir      = Join-Path $PackagingDir ".venv"
$DistDir      = Join-Path $PackagingDir "dist"
$BuildDir     = Join-Path $PackagingDir "build"
$IconFile     = Join-Path $AppDir "orbit.ico"

if (-not (Test-Path $MainPy)) { throw "Entry point not found: $MainPy" }

# Public repo ships icons as base64 text; decode when the binary is absent.
foreach ($name in @("orbit.ico", "orbit.png")) {
    $target = Join-Path $AppDir $name
    $encoded = "$target.b64"
    if ((-not (Test-Path $target)) -and (Test-Path $encoded)) {
        [IO.File]::WriteAllBytes($target,
            [Convert]::FromBase64String((Get-Content -Raw $encoded)))
        Write-Host "Decoded $name from base64"
    }
}

# ---------------------------------------------------------------- version ---
if (-not $Version) {
    $match = Select-String -Path $MainPy -Pattern 'APP_VERSION\s*=\s*["'']([^"'']+)["'']' |
             Select-Object -First 1
    if ($match) { $Version = $match.Matches[0].Groups[1].Value }
}
if (-not $Version) { $Version = "1.0.0" }
if ($Version -notmatch '^\d+\.\d+\.\d+(\.\d+)?$') {
    throw "Version '$Version' must look like 1.2.3 or 1.2.3.4"
}
Write-Host "Orbit Browser version: $Version"

# ------------------------------------------------------------------- venv ---
$VenvPython = Join-Path $VenvDir "Scripts\python.exe"
if ($Clean -and (Test-Path $VenvDir)) { Remove-Item $VenvDir -Recurse -Force }

if (-not (Test-Path $VenvPython)) {
    $launcher = Get-Command py -ErrorAction SilentlyContinue
    if ($launcher) {
        & py -3 -m venv $VenvDir
    } elseif (Get-Command python -ErrorAction SilentlyContinue) {
        & python -m venv $VenvDir
    } else {
        throw "Python 3 not found. Install Python 3.11+ from python.org and retry."
    }
    if ($LASTEXITCODE -ne 0) { throw "venv creation failed (exit $LASTEXITCODE)" }
}

& $VenvPython -m pip install --upgrade pip
if ($LASTEXITCODE -ne 0) { throw "pip upgrade failed (exit $LASTEXITCODE)" }
& $VenvPython -m pip install -r (Join-Path $PackagingDir "requirements.txt")
if ($LASTEXITCODE -ne 0) { throw "pip install failed (exit $LASTEXITCODE)" }

# ------------------------------------------------------- version resource ---
# Windows file-properties version info for OrbitBrowser.exe
$parts = @($Version.Split(".") | ForEach-Object { [int]$_ })
while ($parts.Count -lt 4) { $parts += 0 }
$tuple = ($parts[0..3] -join ", ")

New-Item -ItemType Directory -Force -Path $BuildDir | Out-Null
$VersionFile = Join-Path $BuildDir "version_info.txt"
@"
VSVersionInfo(
  ffi=FixedFileInfo(
    filevers=($tuple),
    prodvers=($tuple),
    mask=0x3f,
    flags=0x0,
    OS=0x40004,
    fileType=0x1,
    subtype=0x0,
    date=(0, 0)
  ),
  kids=[
    StringFileInfo([
      StringTable(
        '040904B0',
        [StringStruct('CompanyName', 'Orbit Browser'),
         StringStruct('FileDescription', 'Orbit Browser'),
         StringStruct('FileVersion', '$Version'),
         StringStruct('InternalName', 'OrbitBrowser'),
         StringStruct('LegalCopyright', 'Copyright (c) Orbit Browser'),
         StringStruct('OriginalFilename', 'OrbitBrowser.exe'),
         StringStruct('ProductName', 'Orbit Browser'),
         StringStruct('ProductVersion', '$Version')])
    ]),
    VarFileInfo([VarStruct('Translation', [1033, 1200])])
  ]
)
"@ | Set-Content -Path $VersionFile -Encoding UTF8

# -------------------------------------------------------------- PyInstaller --
$PyArgs = @(
    "-m", "PyInstaller",
    "--noconfirm",
    "--clean",
    "--onedir",
    "--windowed",
    "--name", "OrbitBrowser",
    "--distpath", $DistDir,
    "--workpath", $BuildDir,
    "--specpath", $BuildDir,
    "--version-file", $VersionFile
)

if (Test-Path $IconFile) {
    $PyArgs += @("--icon", $IconFile)
} else {
    Write-Warning "orbit.ico not found, building with the default PyInstaller icon."
}

# Data files land in _internal\ (sys._MEIPASS), which is where main.py's BASE
# points when frozen. Only bundle what actually exists.
foreach ($name in @("orbit.png", "orbit.ico", "ad.mp4", "tutorial.mp4")) {
    $src = Join-Path $AppDir $name
    if (Test-Path $src) {
        $PyArgs += @("--add-data", "$src;.")
        Write-Host "Bundling $name"
    } else {
        Write-Host "Skipping $name (not present)"
    }
}

$ExtensionsDir = Join-Path $AppDir "extensions"
if ((Test-Path $ExtensionsDir) -and
    (Get-ChildItem $ExtensionsDir -Recurse -File | Select-Object -First 1)) {
    $PyArgs += @("--add-data", "$ExtensionsDir;extensions")
    Write-Host "Bundling extensions\"
} else {
    Write-Host "Skipping extensions\ (missing or empty)"
}

$PyArgs += $MainPy

& $VenvPython @PyArgs
if ($LASTEXITCODE -ne 0) { throw "PyInstaller failed (exit $LASTEXITCODE)" }

$ExePath = Join-Path $DistDir "OrbitBrowser\OrbitBrowser.exe"
if (-not (Test-Path $ExePath)) { throw "Build finished but exe missing: $ExePath" }
Write-Host "Built: $ExePath"

# --------------------------------------------------------------- installer ---
if ($Installer) {
    $iscc = Get-Command ISCC.exe -ErrorAction SilentlyContinue
    $isccPath = if ($iscc) { $iscc.Source } else {
        @("${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe",
          "$env:ProgramFiles\Inno Setup 6\ISCC.exe",
          "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe") |
            Where-Object { Test-Path $_ } | Select-Object -First 1
    }
    if (-not $isccPath) {
        throw "Inno Setup 6 (ISCC.exe) not found. Install it from jrsoftware.org, then rerun with -Installer."
    }
    & $isccPath "/DAppVersion=$Version" (Join-Path $PackagingDir "installer.iss")
    if ($LASTEXITCODE -ne 0) { throw "Inno Setup failed (exit $LASTEXITCODE)" }
    Write-Host "Installer: $(Join-Path $DistDir "installer\OrbitBrowser-Setup-$Version.exe")"
}
