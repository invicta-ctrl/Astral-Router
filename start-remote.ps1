# Starts stack-mcp over HTTP on 127.0.0.1 and, with -Tunnel, publishes it through a cloudflared quick tunnel.
# Works in Windows PowerShell 5.1. The token is never read or printed here: server.ts loads it from .env.
param([switch]$Tunnel)
$ErrorActionPreference = 'Stop'

$envFile = Join-Path $PSScriptRoot '.env'
if (-not (Test-Path -LiteralPath $envFile)) { throw "No .env in $PSScriptRoot (it must define STACK_MCP_TOKEN)." }

# Same precedence as the server: a real environment variable wins over .env.
$port = $env:STACK_MCP_PORT
if (-not $port) {
    foreach ($line in Get-Content -LiteralPath $envFile) {
        if ($line -match '^\s*STACK_MCP_PORT\s*=\s*(\d+)\s*$') { $port = $Matches[1] }
    }
}
if (-not $port) { $port = 8787 }
$port = [int]$port

$github = $env:STACK_MCP_GITHUB_CLIENT_ID
if (-not $github) {
    foreach ($line in Get-Content -LiteralPath $envFile) {
        if ($line -match '^\s*STACK_MCP_GITHUB_CLIENT_ID\s*=\s*(\S+)\s*$') { $github = $Matches[1] }
    }
}

$client = New-Object System.Net.Sockets.TcpClient
$busy = $true
try { $client.Connect('127.0.0.1', $port) } catch { $busy = $false } finally { $client.Close() }
if ($busy) { throw "Port $port already answers. Not starting and not tunnelling: stop that program or set STACK_MCP_PORT." }

$bun = (Get-Command bun.exe -CommandType Application | Select-Object -First 1).Source
$server = $null
try {
    $server = Start-Process -FilePath $bun -ArgumentList 'run', 'server.ts', '--http' -WorkingDirectory $PSScriptRoot -NoNewWindow -PassThru
    $null = $server.Handle

    # Safety: never open a tunnel unless it is stack-mcp that answers on this port.
    $healthy = $false
    $deadline = (Get-Date).AddSeconds(15)
    while (-not $healthy -and (Get-Date) -lt $deadline) {
        if ($server.HasExited) { throw "stack-mcp exited before answering (see the message above)." }
        try {
            $healthy = (Invoke-RestMethod -Uri "http://127.0.0.1:$port/health" -TimeoutSec 2).name -eq 'stack-mcp'
        } catch { }
        if (-not $healthy) { Start-Sleep -Milliseconds 300 }
    }
    if (-not $healthy -or $server.HasExited) { throw "stack-mcp did not answer on http://127.0.0.1:$port/health within 15 seconds." }

    $config = Join-Path $PSScriptRoot 'cloudflared-quick.yml'
    $tokenAt = "STACK_MCP_TOKEN in $envFile"
    if ($env:STACK_MCP_TOKEN) { $tokenAt = 'the STACK_MCP_TOKEN environment variable of this shell' }
    Write-Host ""
    Write-Host "stack-mcp is running on http://127.0.0.1:$port/mcp"
    Write-Host "Tunnel command:  cloudflared tunnel --config `"$config`" --url http://127.0.0.1:$port"
    Write-Host "Gemini web app or claude.ai (OAuth): add a connector with the URL https://<tunnel-host>/mcp"
    if ($github) {
        Write-Host "  When the sign-in page opens, check that its address is your tunnel host."
        Write-Host "  The page asks for GitHub approval: enter the code it shows at https://github.com/login/device"
    } else {
        Write-Host "  When the sign-in page opens, check that its address is your tunnel host, then paste"
        Write-Host "  $tokenAt"
    }
    Write-Host "Clients that accept a header: same URL, Authorization: Bearer <token>   (the token is $tokenAt)"
    Write-Host "A quick tunnel gets a new address on every start, so add the connector again each time."
    Write-Host ""

    if ($Tunnel) {
        if (-not (Get-Command cloudflared -ErrorAction SilentlyContinue)) { throw 'cloudflared is not installed.' }
        & cloudflared tunnel --config $config --url "http://127.0.0.1:$port"
    } else {
        Write-Host "Press Ctrl+C to stop."
        while (-not $server.HasExited) { Start-Sleep -Seconds 1 }
    }
} finally {
    # Only the process started above (and anything it spawned).
    if ($server -and -not $server.HasExited) { & taskkill.exe /PID $server.Id /T /F | Out-Null }
}
