# Rogue Code, Windows. Run it from PowerShell:
#   irm https://raw.githubusercontent.com/zenpyrodigital/rogue-code/main/install.ps1 | iex
# Or save it first, which is what curl users do:
#   curl.exe -fsSL https://raw.githubusercontent.com/zenpyrodigital/rogue-code/main/install.ps1 -o install.ps1; .\install.ps1
$ErrorActionPreference = 'Stop'

$repo = 'https://github.com/zenpyrodigital/rogue-code.git'
$dir = if ($env:ROGUE_DIR) { $env:ROGUE_DIR } else { Join-Path $env:USERPROFILE '.rogue-code' }

function Have($exe) { $null -ne (Get-Command $exe -ErrorAction SilentlyContinue) }
function Die($why) { Write-Host $why -ForegroundColor Red; exit 1 }

foreach ($pair in @(@('git', 'https://git-scm.com/download/win'), @('node', 'https://nodejs.org'), @('npm', 'https://nodejs.org'))) {
  if (-not (Have $pair[0])) { Die "Rogue needs $($pair[0]). Install it from $($pair[1]), open a new window, and run this again." }
}
$major = [int](& node -p 'process.versions.node.split(".")[0]')
if ($major -lt 22) { Die "Node $major is too old. Install Node 22 or later from https://nodejs.org, then run this again." }
if (-not (Have 'docker')) { Write-Host "Docker is not here. Rogue needs it for the build step: https://www.docker.com/get-started/" -ForegroundColor Yellow }
if (-not (Have 'tmux')) { Write-Host "tmux is not here either. Only the Antigravity provider needs it." -ForegroundColor DarkGray }

if (Test-Path (Join-Path $dir '.git')) {
  Write-Host "Updating Rogue in $dir"
  & git -C $dir pull --quiet --ff-only
  if ($LASTEXITCODE -ne 0) { Die "Could not update $dir. Fix that copy, or delete it and run this again." }
} else {
  Write-Host "Installing Rogue into $dir"
  & git clone --quiet $repo $dir
  if ($LASTEXITCODE -ne 0) { Die "Could not download Rogue." }
}

Push-Location $dir
try {
  Write-Host "Installing packages"
  & npm ci --no-fund --no-audit
  if ($LASTEXITCODE -ne 0) { Die "npm ci failed in $dir" }
  Write-Host "Building"
  & npm run build
  if ($LASTEXITCODE -ne 0) { Die "The build failed in $dir" }
  & npm link
  if ($LASTEXITCODE -ne 0) { Die "npm link failed, so rogue is not on your PATH. Run it as node $dir\dist\cli.js" }
} finally { Pop-Location }

Write-Host ""
Write-Host "Done. Open the folder your new app should go in, and run:" -ForegroundColor Green
Write-Host "  rogue"
Write-Host ""
Write-Host "rogue doctor checks Node, your model and Docker. rogue setup picks the models."
Write-Host "To remove it: npm unlink -g rogue-code, then delete $dir"
