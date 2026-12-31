$ErrorActionPreference = "Stop"

$RepoUrl = "https://github.com/Unknown2077/bitchord-flac-addon.git"
$InstallDir = if ($env:INSTALL_DIR) { $env:INSTALL_DIR } else { Join-Path $HOME "bitchord-flac-addon" }

function Write-Step([string]$Message) {
  Write-Host "`n==> $Message" -ForegroundColor Cyan
}

function Fail([string]$Message) {
  Write-Host "`nError: $Message" -ForegroundColor Red
  exit 1
}

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  Fail "git is required. Install it with: winget install Git.Git (then reopen PowerShell)."
}

if (-not (Get-Command node -ErrorAction SilentlyContinue) -or -not (Get-Command npm -ErrorAction SilentlyContinue)) {
  Fail "Node.js 22.12+ is required. Install it with: winget install OpenJS.NodeJS.LTS (then reopen PowerShell)."
}

& node -e 'const [maj,min]=process.versions.node.split(".").map(Number); process.exit(maj>22||(maj===22&&min>=12)?0:1)'
if ($LASTEXITCODE -ne 0) {
  $NodeVer = (& node -v)
  Fail "Node.js $NodeVer is too old. Please upgrade to Node.js 22.12+ (winget install OpenJS.NodeJS.LTS)."
}

if (Test-Path (Join-Path $InstallDir ".git")) {
  Write-Step "Updating existing clone in $InstallDir"
  & git -C $InstallDir pull --ff-only
  if ($LASTEXITCODE -ne 0) { Fail "git pull failed." }
} elseif (Test-Path $InstallDir) {
  Fail "$InstallDir already exists and is not a git repo. Set `$env:INSTALL_DIR to another folder and retry."
} else {
  Write-Step "Cloning bitchord-flac-addon into $InstallDir"
  & git clone --depth 1 $RepoUrl $InstallDir
  if ($LASTEXITCODE -ne 0) { Fail "git clone failed." }
}

Push-Location $InstallDir
try {
  Write-Step "Installing dependencies"
  & npm install --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { Fail "npm install failed." }

  $PrevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  & npx wrangler whoami *> $null
  $WhoamiExit = $LASTEXITCODE
  $ErrorActionPreference = $PrevEap
  if ($WhoamiExit -ne 0) {
    Write-Step "Signing in to Cloudflare (a browser window will open)"
    & npx wrangler login
    if ($LASTEXITCODE -ne 0) { Fail "Cloudflare login failed." }
  }

  Write-Step "Deploying Worker to Cloudflare"
  $PrevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  $DeployLines = & npx wrangler deploy 2>&1
  $DeployExit = $LASTEXITCODE
  $ErrorActionPreference = $PrevEap
  $DeployLines | ForEach-Object { Write-Host $_ }
  if ($DeployExit -ne 0) { Fail "wrangler deploy failed." }

  $DeployText = ($DeployLines | Out-String)
  $Match = [regex]::Match($DeployText, 'https://[A-Za-z0-9._-]+\.workers\.dev')
  if (-not $Match.Success) {
    Fail "Deploy finished, but could not detect your workers.dev URL from Wrangler output."
  }
  $WorkerUrl = $Match.Value

  $SecretToken = ""
  $HasExistingSecret = $false
  $SecretList = ""
  try {
    $SecretList = (& npx wrangler secret list 2>$null | Out-String)
  } catch {
    $SecretList = ""
  }
  if ($SecretList -match '"ADDON_SECRET"') {
    $HasExistingSecret = $true
    Write-Step "Keeping existing ADDON_SECRET already configured on Cloudflare"
  } else {
    $Reply = "Y"
    if ($env:ALLOW_PUBLIC -eq "1") {
      $Reply = "n"
    } else {
      try {
        $Reply = Read-Host "`nLock this Worker behind a private ADDON_SECRET token? (Recommended to block scrapers) [Y/n]"
      } catch {
        $Reply = "Y"
      }
    }
    if ($Reply -match '^[nN](o)?$') {
      Write-Host "Warning: leaving this Worker public can allow bots to exhaust Cloudflare's 100k/day free limit." -ForegroundColor Yellow
    } else {
      $SecretToken = (& node -e 'console.log(require("node:crypto").randomBytes(18).toString("base64url"))').Trim()
      Write-Step "Uploading ADDON_SECRET to Cloudflare"
      $SecretToken | & npx wrangler secret put ADDON_SECRET | Out-Null
      if ($LASTEXITCODE -ne 0) { Fail "Failed to upload ADDON_SECRET." }
    }
  }

  if ($SecretToken) {
    $ManifestUrl = "$WorkerUrl/$SecretToken/manifest.json"
  } elseif ($HasExistingSecret) {
    $ManifestUrl = "$WorkerUrl/<YOUR_EXISTING_ADDON_SECRET>/manifest.json"
  } else {
    $ManifestUrl = "$WorkerUrl/manifest.json"
  }

  Write-Host "`n============================================================" -ForegroundColor Green
  Write-Host "Deployment complete." -ForegroundColor Green
  Write-Host ""
  Write-Host "Add this Manifest URL in BitChord:"
  Write-Host "  BitChord -> Settings -> Sources -> Add Addon"
  Write-Host ""
  Write-Host "  $ManifestUrl" -ForegroundColor Yellow
  Write-Host ""
  Write-Host "To update later, re-run this installer or run:"
  Write-Host "  cd `"$InstallDir`"; git pull; npm run deploy"
  Write-Host "============================================================" -ForegroundColor Green
} finally {
  Pop-Location
}
