param(
  [string]$Version = $(if ($env:FLUNNER_VERSION) { $env:FLUNNER_VERSION } else { "latest" }),
  [switch]$FromSource = ($env:FLUNNER_FROM_SOURCE -eq "1" -or $env:FLUNNER_FROM_SOURCE -eq "true"),
  [string]$Dir = $(if ($env:FLUNNER_INSTALL_DIR) { $env:FLUNNER_INSTALL_DIR } else { Join-Path $HOME ".gemini\config\plugins\flunner" }),
  [switch]$Uninstall = ($env:FLUNNER_UNINSTALL -eq "1" -or $env:FLUNNER_UNINSTALL -eq "true"),
  [switch]$Help
)

$ErrorActionPreference = "Stop"

$Repo = if ($env:FLUNNER_REPO) { $env:FLUNNER_REPO } else { "tihonovaaybeniz-code/flunner-antigravity-plugin" }

function Show-Usage {
  @"
Flunner Antigravity Plugin Installer (Windows PowerShell)

Usage:
  .\install.ps1 [options]

One-liner (PowerShell):
  irm https://raw.githubusercontent.com/$Repo/main/install.ps1 | iex

Options:
  -Version <tag>   Install a specific release tag (e.g. v0.2.0). Default: latest (env: FLUNNER_VERSION)
  -FromSource      Clone repository and build locally instead of downloading release zip (env: FLUNNER_FROM_SOURCE=1)
  -Dir <path>      Target install directory (default: %USERPROFILE%\.gemini\config\plugins\flunner)
  -Uninstall       Remove the installed Flunner plugin (env: FLUNNER_UNINSTALL=1)
  -Help            Show this help message
"@
}

if ($Help) {
  Show-Usage
  exit 0
}

if ($Uninstall) {
  if (Test-Path -LiteralPath $Dir) {
    Remove-Item -LiteralPath $Dir -Recurse -Force
    Write-Host "[flunner] Uninstalled plugin from: $Dir"
  } else {
    Write-Host "[flunner] Nothing to uninstall at: $Dir"
  }
  exit 0
}

# Ensure TLS 1.2 for Windows PowerShell 5.1 when contacting GitHub API/Releases
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
  # ignore on newer .NET runtimes
}

$TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("flunner-install-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $TmpDir -Force | Out-Null

function Install-Directory {
  param([string]$SourceDir, [string]$DestDir)
  $ParentDir = Split-Path -Parent $DestDir
  if ($ParentDir -and -not (Test-Path -LiteralPath $ParentDir)) {
    New-Item -ItemType Directory -Path $ParentDir -Force | Out-Null
  }
  if (Test-Path -LiteralPath $DestDir) {
    Remove-Item -LiteralPath $DestDir -Recurse -Force
  }
  New-Item -ItemType Directory -Path $DestDir -Force | Out-Null
  Copy-Item -Path (Join-Path $SourceDir "*") -Destination $DestDir -Recurse -Force
}

function Install-FromRelease {
  if ($Version -eq "latest") {
    $ApiUrl = "https://api.github.com/repos/$Repo/releases/latest"
  } else {
    $ApiUrl = "https://api.github.com/repos/$Repo/releases/tags/$Version"
  }

  Write-Host "[flunner] Checking GitHub Release ($Version) from $Repo..."
  $Headers = @{
    "Accept"     = "application/vnd.github+json"
    "User-Agent" = "flunner-installer"
  }

  try {
    $Release = Invoke-RestMethod -Uri $ApiUrl -Headers $Headers -UseBasicParsing
  } catch {
    return $false
  }

  $Asset = $null
  if ($Release -and $Release.assets) {
    $Asset = $Release.assets | Where-Object { $_.name -match "^flunner-plugin-.*\.zip$" } | Select-Object -First 1
  }
  if (-not $Asset -or -not $Asset.browser_download_url) {
    return $false
  }

  $DownloadUrl = [string]$Asset.browser_download_url
  $ArchivePath = Join-Path $TmpDir "flunner-plugin.zip"
  $ExtractDir = Join-Path $TmpDir "extract"

  Write-Host "[flunner] Downloading $DownloadUrl..."
  Invoke-WebRequest -Uri $DownloadUrl -OutFile $ArchivePath -Headers @{ "User-Agent" = "flunner-installer" } -UseBasicParsing

  New-Item -ItemType Directory -Path $ExtractDir -Force | Out-Null
  Expand-Archive -LiteralPath $ArchivePath -DestinationPath $ExtractDir -Force

  $SrcPluginDir = $null
  if (Test-Path -LiteralPath (Join-Path $ExtractDir "plugin.json")) {
    $SrcPluginDir = $ExtractDir
  } elseif (Test-Path -LiteralPath (Join-Path $ExtractDir "plugin\plugin.json")) {
    $SrcPluginDir = Join-Path $ExtractDir "plugin"
  } else {
    Write-Error "[flunner] Error: invalid release archive (plugin.json not found)"
    return $false
  }

  Install-Directory -SourceDir $SrcPluginDir -DestDir $Dir
  return $true
}

function Install-FromSource {
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    throw "[flunner] Error: git is required for -FromSource installation."
  }
  if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    throw "[flunner] Error: Node.js (>=20) and npm are required for -FromSource installation."
  }

  $RepoUrl = "https://github.com/$Repo.git"
  $RepoDir = Join-Path $TmpDir "repo"
  Write-Host "[flunner] Cloning $RepoUrl..."
  if ($Version -ne "latest") {
    & git clone --depth 1 --branch $Version $RepoUrl $RepoDir
  } else {
    & git clone --depth 1 $RepoUrl $RepoDir
  }
  if ($LASTEXITCODE -ne 0) {
    throw "[flunner] git clone failed with exit code $LASTEXITCODE"
  }

  Write-Host "[flunner] Installing dependencies and building plugin..."
  Push-Location $RepoDir
  try {
    & npm ci
    if ($LASTEXITCODE -ne 0) { throw "[flunner] npm ci failed with exit code $LASTEXITCODE" }
    & npm run build
    if ($LASTEXITCODE -ne 0) { throw "[flunner] npm run build failed with exit code $LASTEXITCODE" }
  } finally {
    Pop-Location
  }

  Install-Directory -SourceDir (Join-Path $RepoDir "plugin") -DestDir $Dir
}

try {
  if ($FromSource) {
    Install-FromSource
  } else {
    $ok = Install-FromRelease
    if (-not $ok) {
      Write-Host "[flunner] Release archive unavailable, falling back to source build..."
      Install-FromSource
    }
  }

  # Verify installed artifacts
  $Required = @(
    "plugin.json",
    "mcp_config.json",
    "bin\server.mjs",
    "ui\app.html",
    "skills\flunner\SKILL.md"
  )
  foreach ($Rel in $Required) {
    $Full = Join-Path $Dir $Rel
    if (-not (Test-Path -LiteralPath $Full -PathType Leaf)) {
      throw "[flunner] Verification failed: missing $Full"
    }
  }

  Write-Host ""
  Write-Host "[flunner] Installed successfully to: $Dir"
  if (Get-Command agy -ErrorAction SilentlyContinue) {
    try {
      & agy plugin validate --strict $Dir
    } catch {
      # non-fatal validation warning
    }
  }
  Write-Host ""
  Write-Host "Next steps in Antigravity:"
  Write-Host "  1. Open Customizations -> Plugins and enable Flunner (customization://flunner)"
  Write-Host "  2. Send a prompt such as: ""Open Flunner workbench and list my current projects"""
} finally {
  if (Test-Path -LiteralPath $TmpDir) {
    Remove-Item -LiteralPath $TmpDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
