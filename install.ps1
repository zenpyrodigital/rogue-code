# Rogue Code, Windows. Run it from PowerShell (not cmd, not ISE):
#   irm https://raw.githubusercontent.com/zenpyrodigital/rogue-code/main/install.ps1 | iex
# Saving it to a file instead? Unblock it first, or the policy refuses to run it:
#   curl.exe -fsSL https://raw.githubusercontent.com/zenpyrodigital/rogue-code/main/install.ps1 -o install.ps1; Unblock-File .\install.ps1; .\install.ps1
$ErrorActionPreference = 'Stop'

$repo = 'https://github.com/zenpyrodigital/rogue-code.git'
$dir = if ($env:ROGUE_DIR) { $env:ROGUE_DIR } elseif ($env:USERPROFILE) { Join-Path $env:USERPROFILE '.rogue-code' } else { Join-Path $HOME '.rogue-code' }
$log = Join-Path ([System.IO.Path]::GetTempPath()) 'rogue-install.log'
$script:ok = $true

# Nothing here calls exit: the script is usually pasted into iex, and exit closes the whole window,
# taking the reason with it.
function Fail($why) {
  Write-Host ''
  Write-Host "Stopped: $why" -ForegroundColor Red
  Write-Host 'Nothing is half-installed. Fix what the line above says, then run the same command again.'
  Write-Host "Full output is in $log"
  $script:ok = $false
}
# Windows has npm.cmd and node.exe; npm.ps1 is unsigned, so a tighter execution policy kills a bare
# `npm` even when npm itself is fine. Always take the .cmd/.exe when it exists.
function Find($name) {
  foreach ($candidate in @("$name.cmd", "$name.exe", $name)) {
    $c = Get-Command $candidate -ErrorAction SilentlyContinue
    if ($c) { return $c.Source }
  }
}

try { Start-Transcript -Path $log -Force | Out-Null } catch { $log = 'this window' }

$git = Find 'git'
$node = Find 'node'
$npm = Find 'npm'
foreach ($pair in @(@($git, 'git', 'https://git-scm.com/download/win'), @($node, 'node', 'https://nodejs.org'), @($npm, 'npm', 'https://nodejs.org'))) {
  if (-not $pair[0]) { Fail "Rogue needs $($pair[1]). Install it from $($pair[2]), open a new window, and run this again."; break }
}
if ($script:ok) {
  # `node -v` takes no argument at all, so nothing can be requoted on the way to the exe.
  # Windows PowerShell drops embedded double quotes from a native command's argument, and
  # `process.versions.node.split(".")[0]` arrives as split(.)[0], a syntax error, so the gate saw 0.
  $version = (& $node -v) -replace '^v', ''
  $major = 0
  if ($version -match '^(\d+)\.') { $major = [int]$Matches[1] }
  if ($major -lt 22) { Fail "Node is $(if ($version) { "v$version" } else { 'not answering' }), and Rogue needs 22 or later. Install it from https://nodejs.org, open a new window, and run this again." }
}
if ($script:ok) {
  if (-not (Find 'docker')) { Write-Host 'Docker is not here. Rogue needs it for the build step: https://www.docker.com/get-started/' -ForegroundColor Yellow }
  if (-not (Find 'tmux')) { Write-Host 'tmux is not here either. Only the Antigravity provider needs it.' -ForegroundColor DarkGray }
  if (Test-Path (Join-Path $dir '.git')) {
    Write-Host "Updating Rogue in $dir"
    & $git -C $dir pull --quiet --ff-only
    if ($LASTEXITCODE -ne 0) { Fail "Could not update $dir. Fix that copy, or delete it and run this again." }
  } else {
    Write-Host "Installing Rogue into $dir"
    & $git clone --quiet $repo $dir
    if ($LASTEXITCODE -ne 0) { Fail "Could not download Rogue from $repo" }
  }
}
if ($script:ok) {
  Push-Location $dir
  try {
    Write-Host 'Installing packages'
    & $npm ci --no-fund --no-audit
    if ($LASTEXITCODE -ne 0) { Fail "npm ci failed in $dir" }
    if ($script:ok) {
      Write-Host 'Building'
      & $npm run build
      if ($LASTEXITCODE -ne 0) { Fail "The build failed in $dir" }
    }
    # npm link needs the per-user npm prefix on PATH. When it is not, a global install of the folder
    # puts the same command in place.
    if ($script:ok) {
      & $npm link 2>&1 | Out-Null
      if ($LASTEXITCODE -ne 0) {
        Write-Host 'npm link did not work, so installing the command another way' -ForegroundColor Yellow
        & $npm install -g . --no-fund --no-audit 2>&1 | Out-Null
      }
    }
  } finally { Pop-Location }
}

if ($script:ok) {
  Write-Host ''
  Write-Host 'Done. Open the folder your new app should go in, and run:' -ForegroundColor Green
  Write-Host $(if (Find 'rogue') { '  rogue' } else { "  node `"$dir\dist\cli.js`"" })
  Write-Host ''
  Write-Host 'rogue doctor checks Node, your model and Docker. rogue setup picks the models.'
  Write-Host "To remove it: npm unlink -g rogue-code, then delete $dir"
} else {
  Write-Host ''
  if (Test-Path $dir) { Write-Host "A partial copy may be in $dir." }
  Write-Host "Log: $log"
}
try { Stop-Transcript | Out-Null } catch { }
