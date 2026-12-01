# Registers a per-user scheduled task that starts the recorder hidden at logon (only if not already running).
# Remove with: Unregister-ScheduledTask -TaskName "NAVigator-Recorder" -Confirm:$false
$root = Split-Path -Parent $PSScriptRoot
$vbs = Join-Path $root "scripts\recorder-autostart.vbs"
$action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$vbs`"" -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$trigger.Delay = "PT1M"
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName "NAVigator-Recorder" -Description "Stocks Maxxing NAVigator read-only market recorder (D:\Coding\Stocks Maxxing). Hidden; no-op if already running." -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Get-ScheduledTask -TaskName "NAVigator-Recorder" | Select-Object TaskName, State
