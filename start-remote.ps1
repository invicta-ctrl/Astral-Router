# Starts astral-router over HTTP on 127.0.0.1 and, with -Tunnel, publishes it through a cloudflared tunnel:
# the named one in cloudflared-named.yml if that file is here, else a quick tunnel.
# Works in Windows PowerShell 5.1. The token is never read or printed here: server.ts loads it from .env.
param([switch]$Tunnel)
$ErrorActionPreference = 'Stop'

$envFile = Join-Path $PSScriptRoot '.env'
if (-not (Test-Path -LiteralPath $envFile)) { throw "No .env in $PSScriptRoot (it must define ASTRAL_ROUTER_TOKEN)." }

# Same precedence as the server: a real environment variable wins over .env.
function Get-Setting($name, $pattern = '\S+') {
    $value = [Environment]::GetEnvironmentVariable($name)
    if (-not $value) {
        foreach ($line in Get-Content -LiteralPath $envFile) {
            if ($line -match "^\s*$name\s*=\s*($pattern)\s*$") { $value = $Matches[1] }
        }
    }
    $value
}

$port = Get-Setting 'ASTRAL_ROUTER_PORT' '\d+'
if (-not $port) { $port = 8787 }
$port = [int]$port

$github = Get-Setting 'ASTRAL_ROUTER_GITHUB_CLIENT_ID'

# A named tunnel (permanent address) is used when its settings file is next to this script.
$named = Join-Path $PSScriptRoot 'cloudflared-named.yml'
$publicHost = $null
if (Test-Path -LiteralPath $named) {
    $publicHost = Get-Setting 'ASTRAL_ROUTER_PUBLIC_HOST'
    if (-not $publicHost) { throw "$named exists but ASTRAL_ROUTER_PUBLIC_HOST is not set. Set it in $envFile to the tunnel's host name, or sign-in answers 404 there." }
    # The health check below covers $port only, so the tunnel must lead there.
    if ((Get-Content -LiteralPath $named -Raw) -notmatch "service:\s*http://127\.0\.0\.1:$port\b") { throw "$named must send its hostname to http://127.0.0.1:$port." }
}

$client = New-Object System.Net.Sockets.TcpClient
$busy = $true
try { $client.Connect('127.0.0.1', $port) } catch { $busy = $false } finally { $client.Close() }
if ($busy -and $Tunnel) {
    # Self-heal: if server.ts is orphaned on $port without an active router cloudflared, recycle it instead of aborting into HTTP 530.
    $tunnelAlive = Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like "*$PSScriptRoot\cloudflared-*.yml*" }
    if (-not $tunnelAlive) {
        Get-CimInstance Win32_Process -Filter "Name='bun.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.CommandLine -like "*$PSScriptRoot\server.ts*--http*" } |
            ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        Start-Sleep -Seconds 1
        $client2 = New-Object System.Net.Sockets.TcpClient
        $busy = $true
        try { $client2.Connect('127.0.0.1', $port) } catch { $busy = $false } finally { $client2.Close() }
    }
}
if ($busy) { throw "Port $port already answers. Not starting and not tunnelling: stop that program or set ASTRAL_ROUTER_PORT." }

$bun = (Get-Command bun.exe -CommandType Application | Select-Object -First 1).Source
$remoteLog = Join-Path $PSScriptRoot 'remote.log'
function Log-Event([string]$msg) {
    Add-Content -LiteralPath $remoteLog -Value ("$(Get-Date -Format 'o') $msg") -ErrorAction SilentlyContinue
}

$backoff = 2
while ($true) {
    $server = $cloudflared = $null
    $updated = $crashed = $false
    $startedAt = Get-Date
    try {
        $server = Start-Process -FilePath $bun -ArgumentList 'run', "`"$PSScriptRoot\server.ts`"", '--http' -WorkingDirectory $PSScriptRoot -NoNewWindow -PassThru
        $null = $server.Handle

        # Safety: never open a tunnel unless it is astral-router that answers on this port.
        $healthy = $false
        $deadline = (Get-Date).AddSeconds(30)
        while (-not $healthy -and (Get-Date) -lt $deadline) {
            if ($server.HasExited) { throw "astral-router exited before answering (code $($server.ExitCode))." }
            try {
                $healthy = (Invoke-RestMethod -Uri "http://127.0.0.1:$port/health" -TimeoutSec 2).name -eq 'astral-router'
            } catch { }
            if (-not $healthy) { Start-Sleep -Milliseconds 300 }
        }
        if (-not $healthy -or $server.HasExited) { throw "astral-router did not answer on http://127.0.0.1:$port/health within 30 seconds." }

        if ($publicHost) {
            $address = $publicHost
            $tunnelArgs = 'tunnel', '--config', "`"$named`"", 'run'
            $command = "cloudflared tunnel --config `"$named`" run"
        } else {
            $address = '<tunnel-host>'
            $config = Join-Path $PSScriptRoot 'cloudflared-quick.yml'
            $tunnelArgs = 'tunnel', '--config', "`"$config`"", '--url', "http://127.0.0.1:$port"
            $command = "cloudflared tunnel --config `"$config`" --url http://127.0.0.1:$port"
        }
        $tokenAt = "ASTRAL_ROUTER_TOKEN in $envFile"
        if ($env:ASTRAL_ROUTER_TOKEN) { $tokenAt = 'the ASTRAL_ROUTER_TOKEN environment variable of this shell' }
        Write-Host ""
        Write-Host "astral-router is running on http://127.0.0.1:$port/mcp"
        if ($publicHost) { Write-Host "Permanent address: https://$publicHost/mcp" }
        Write-Host "Tunnel command:  $command"
        Write-Host "Gemini web app or claude.ai (OAuth): add a connector with the URL https://$address/mcp"
        if ($github) {
            Write-Host "  When the sign-in page opens, check that its address is your tunnel host."
            Write-Host "  The page asks for GitHub approval: enter the code it shows at https://github.com/login/device"
        } else {
            Write-Host "  When the sign-in page opens, check that its address is your tunnel host, then paste"
            Write-Host "  $tokenAt"
        }
        Write-Host "Clients that accept a header: same URL, Authorization: Bearer <token>   (the token is $tokenAt)"
        if (-not $publicHost) { Write-Host "A quick tunnel gets a new address on every start, so add the connector again each time." }
        Write-Host ""

        if ($Tunnel) {
            if (-not (Get-Command cloudflared -ErrorAction SilentlyContinue)) { throw 'cloudflared is not installed.' }
            $cloudflared = Start-Process -FilePath (Get-Command cloudflared -CommandType Application | Select-Object -First 1).Source `
                -ArgumentList $tunnelArgs -NoNewWindow -PassThru
            $null = $cloudflared.Handle
            Log-Event "started server=$($server.Id) cloudflared=$($cloudflared.Id) port=$port"
            $running = & git -C $PSScriptRoot rev-parse HEAD
            $request = Join-Path $PSScriptRoot 'update.request' # written by the server when GitHub reports a push
            $check = $true # once at start, for pushes made while this was offline
            $lastHealth = (Get-Date).AddSeconds(60)
            $healthFails = 0
            $recycle = $false
            while (-not $cloudflared.HasExited -and -not $server.HasExited -and -not $updated) {
                Start-Sleep -Seconds 1
                if (((Get-Date) - $lastHealth).TotalSeconds -ge 30) {
                    $lastHealth = Get-Date
                    try {
                        $ok = (Invoke-RestMethod -Uri "http://127.0.0.1:$port/health" -TimeoutSec 5).name -eq 'astral-router'
                        if ($ok) { $healthFails = 0 } else { $healthFails++ }
                    } catch { $healthFails++ }
                    if ($healthFails -ge 3) {
                        Log-Event "health check failed 3x on port=$port; recycling router"
                        $recycle = $true
                        break
                    }
                }
                # Only with a permanent address: a restart would give a quick tunnel a new one.
                if ($publicHost -and ($check -or (Test-Path -LiteralPath $request))) {
                    $check = $false
                    Remove-Item -LiteralPath $request -ErrorAction SilentlyContinue
                    try { $updated = [bool](& (Join-Path $PSScriptRoot 'update.ps1') -Running $running | Select-Object -Last 1) }
                    catch { Write-Host "Update check failed: $_" }
                }
            }
            $crashed = $server.HasExited -or $cloudflared.HasExited -or $recycle
            if ($crashed) { Log-Event "exited serverExited=$($server.HasExited) cloudflaredExited=$($cloudflared.HasExited) recycle=$recycle" }
        } else {
            Write-Host "Press Ctrl+C to stop."
            while (-not $server.HasExited) { Start-Sleep -Seconds 1 }
            break
        }
    } catch {
        Log-Event "error: $_"
        if (-not $Tunnel) { throw }
        $crashed = $true
    } finally {
        # Only the processes started above (and anything they spawned).
        foreach ($started in $cloudflared, $server) {
            if ($started -and -not $started.HasExited) { & taskkill.exe /PID $started.Id /T /F | Out-Null; $null = $started.WaitForExit(5000) }
        }
    }

    if ($updated) {
        Log-Event "restarting after update"
        & $PSCommandPath -Tunnel
        break
    }
    if (-not $crashed) { break }
    if (((Get-Date) - $startedAt).TotalSeconds -ge 60) { $backoff = 2 }
    Log-Event "restarting in ${backoff}s"
    Start-Sleep -Seconds $backoff
    $backoff = [Math]::Min(30, $backoff * 2)
}
