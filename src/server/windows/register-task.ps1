# Register the "audiobook-server" scheduled task for the user who runs this script.
#
# The server must run in the user's interactive logon session: Windows Credential
# Manager (the access token, and the DeepSeek key from M2) cannot be read from an
# SSH session that logged in with a key. The task starts 30 s after logon and can be
# started or stopped over SSH with Start-ScheduledTask / Stop-ScheduledTask, but only
# while the user is logged on (an Interactive task cannot run at the login screen).
# Stop-ScheduledTask kills the process; an upload cut off that way leaves a staging
# folder that the server removes later.
#
# Deployed layout: <AppDir>\server (this project, with its .venv) and <AppDir>\web.
# Usage (elevation may be required to register an at-logon trigger):
#   powershell -NoProfile -ExecutionPolicy Bypass -File register-task.ps1 [-AppDir <dir>]
param(
    [string]$AppDir = (Join-Path $env:USERPROFILE "tts\audiobook-app")
)
$ErrorActionPreference = "Stop"

$serverDir = Join-Path $AppDir "server"
$pythonw = Join-Path $serverDir ".venv\Scripts\pythonw.exe"
if (-not (Test-Path $pythonw)) { throw "missing $pythonw (run uv sync in $serverDir first)" }

$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $pythonw -Argument "-m audiobook.serve" -WorkingDirectory $serverDir
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$trigger.Delay = "PT30S"  # let Tailscale come up first; serve.py also waits for it
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew `
    -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask -TaskName "audiobook-server" -Description "Audiobook server (Tailscale HTTPS only)" `
    -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Get-ScheduledTask -TaskName "audiobook-server" | Select-Object TaskName, State
