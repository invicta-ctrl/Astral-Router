# Brings this folder to the newest commit on GitHub's main branch. Returns $true when the code changed, so that
# start-remote.ps1 can restart. Whatever is pushed to main runs on this PC: the GitHub account is the lock.
# A new version must pass its tests and start on a spare port, or the folder goes back to the version before it.
# -Running is the commit the server runs now: a change pushed from this very folder needs only the restart.
param([string]$Running)
$ErrorActionPreference = 'Continue' # git writes progress to stderr; exit codes decide here
$env:GIT_TERMINAL_PROMPT = '0'
$env:GCM_INTERACTIVE = 'never'
$log = Join-Path $PSScriptRoot 'update.log'

function Invoke-Git { & git -C $PSScriptRoot @args }
function Write-Log($text) {
    # The same message is not repeated again.
    $last = if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Tail 1 }
    if ("$last" -notlike "*  $text") { Add-Content -LiteralPath $log -Encoding UTF8 "$(Get-Date -Format 'yyyy-MM-dd HH:mm')  $text" }
}

function Install-Packages { & bun install --cwd $PSScriptRoot --frozen-lockfile --ignore-scripts | Out-Null; $LASTEXITCODE -eq 0 }

function Test-Version {
    foreach ($file in Get-ChildItem -LiteralPath $PSScriptRoot -Filter '*.ps1' -File) {
        $errors = $null
        $null = [System.Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$null, [ref]$errors)
        if ($errors) { return $false }
    }
    if (-not (Install-Packages)) { return $false }
    & bun run --cwd $PSScriptRoot test | Out-Null
    if ($LASTEXITCODE -ne 0) { return $false }

    $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, 0)
    $listener.Start(); $spare = $listener.LocalEndpoint.Port; $listener.Stop()
    $before = $env:ASTRAL_ROUTER_PORT
    $trial = $null
    try {
        $env:ASTRAL_ROUTER_PORT = "$spare"
        $trial = Start-Process -FilePath (Get-Command bun.exe -CommandType Application | Select-Object -First 1).Source `
            -ArgumentList 'run', "`"$PSScriptRoot\server.ts`"", '--http' -WorkingDirectory $PSScriptRoot -NoNewWindow -PassThru
        for ($i = 0; $i -lt 30 -and -not $trial.HasExited; $i++) {
            try { if ((Invoke-RestMethod -Uri "http://127.0.0.1:$spare/health" -TimeoutSec 2).name -eq 'astral-router') { return $true } } catch { }
            Start-Sleep -Milliseconds 500
        }
        return $false
    } finally {
        $env:ASTRAL_ROUTER_PORT = $before
        if ($trial -and -not $trial.HasExited) { Stop-Process -Id $trial.Id -Force }
    }
}

Invoke-Git -c http.lowSpeedLimit=1 -c http.lowSpeedTime=20 fetch -q origin main
if ($LASTEXITCODE -ne 0) { return $false } # offline: the next push or start checks again
$old = Invoke-Git rev-parse HEAD
$new = Invoke-Git rev-parse FETCH_HEAD
$pushedHere = $old -eq $new
if ($pushedHere) {
    if (-not $Running -or $Running -eq $new) { return $false }
} else {
    Invoke-Git merge-base --is-ancestor $new $old
    if ($LASTEXITCODE -eq 0) { return $false } # this PC has commits that are not pushed yet
}

if ((Test-Path -LiteralPath $log) -and (Select-String -LiteralPath $log -SimpleMatch "rejected $new" -Quiet)) { return $false }
if ((Invoke-Git rev-parse --abbrev-ref HEAD) -ne 'main') { Write-Log 'skipped: this folder is not on the main branch'; return $false }
if (Invoke-Git status --porcelain --untracked-files=no) { Write-Log 'skipped: files on this PC have changes that are not committed'; return $false }
if (-not $pushedHere) { Invoke-Git merge -q --ff-only $new | Out-Null }
if (-not $pushedHere -and $LASTEXITCODE -ne 0) { Write-Log 'skipped: this PC and GitHub have different commits, or a new file is in the way'; return $false }

if (Test-Version) { Write-Log "updated to $new"; return $true }
# Nothing is lost by going back, even for a commit made here: it is on GitHub.
Invoke-Git reset -q --keep $(if ($pushedHere) { $Running } else { $old })
if ($LASTEXITCODE -ne 0) { Write-Log "could not go back from ${new}: fix this folder by hand"; return $false }
$null = Install-Packages
Write-Log "rejected $new (its tests or start-up failed); the server keeps running the version before it"
return $false
