# Starts Astral Router (server and tunnel) hidden, now and whenever you sign in to Windows.
#   -Stop    take it offline until the next sign-in
#   -Remove  take it offline and stop starting it at sign-in
param([switch]$Stop, [switch]$Remove)
$ErrorActionPreference = 'Stop'
$name = 'Astral Router'

if ($Stop -or $Remove) {
    # Ending the task would kill only the launcher and leave these two running. Matching --http spares the
    # copies of server.ts that desktop apps run over stdio.
    # The launcher goes first, or it would restart them.
    foreach ($ours in @('wscript.exe', "*$PSScriptRoot\run-hidden.vbs*"), @('powershell.exe', "*-File*$PSScriptRoot\start-remote.ps1*-Tunnel*"), @('cloudflared.exe', "*$PSScriptRoot\cloudflared-*.yml*"), @('bun.exe', "*$PSScriptRoot\server.ts*--http*")) {
        Get-CimInstance Win32_Process -Filter "Name='$($ours[0])'" | Where-Object { $_.CommandLine -like $ours[1] } |
            ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    }
    if ($Remove) { Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue }
    Write-Host "$name is offline."
    return
}

$launcher = Join-Path $PSScriptRoot 'start-remote.ps1'
$vbs = Join-Path $PSScriptRoot 'run-hidden.vbs'
if (-not (Test-Path -LiteralPath $vbs)) {
    @"
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "$PSScriptRoot"
sh.Run "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File ""$launcher"" -Tunnel", 0, False
"@ | Set-Content -LiteralPath $vbs -Encoding ASCII
}
$action = New-ScheduledTaskAction -Execute 'wscript.exe' -WorkingDirectory $PSScriptRoot `
    -Argument "//B //Nologo `"$vbs`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$trigger.Delay = 'PT30S' # give the network time to come up
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
    -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
$null = Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Force `
    -Description 'Runs the Astral Router MCP server and its Cloudflare tunnel.'
Start-ScheduledTask -TaskName $name
Write-Host "$name is starting now, and will start 30 seconds after each Windows sign-in."
