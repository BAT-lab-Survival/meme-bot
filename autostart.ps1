# Automatic start for the meme bot (used by autostart-on.bat, autostart-off.bat and stop-bot.bat).
#   -Mode On   : start the bot automatically every time Windows starts (even before anyone logs in),
#                restart it if it crashes, and start it right now in the background.
#   -Mode Off  : stop the automatic start and stop the background bot.
#   -Mode Stop : stop the background bot now (the automatic start stays on for the next Windows start).
# Needs administrator rights once (Windows asks "Do you want to allow this app...?": click Yes).

param(
  [ValidateSet('On', 'Off', 'Stop')][string]$Mode = 'On',
  [string]$User = "$env:USERDOMAIN\$env:USERNAME"
)

$ErrorActionPreference = 'Stop'
$TaskName = 'Meme Bot'
$Dir = Split-Path -Parent $PSCommandPath

$isAdmin = (New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  Write-Host "Windows will now ask for permission. Please click YES."
  $argList = "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Mode $Mode -User `"$User`""
  try {
    $p = Start-Process powershell.exe -Verb RunAs -ArgumentList $argList -Wait -PassThru
    exit $p.ExitCode
  } catch {
    Write-Host "Permission was not given, so nothing was changed."
    exit 1
  }
}

function Stop-Bot {
  try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction Stop } catch { }
  foreach ($name in 'keeper.pid', 'bot.pid') {
    $file = Join-Path $Dir "data\$name"
    if (Test-Path $file) {
      $procId = [int](Get-Content $file -Raw)
      $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
      if ($proc -and $proc.ProcessName -eq 'node') { Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue }
      Remove-Item $file -Force -ErrorAction SilentlyContinue
    }
  }
}

try {
  if ($Mode -eq 'On') {
    $node = (Get-Command node.exe).Source
    $action = New-ScheduledTaskAction -Execute $node -Argument "`"$Dir\keeper.js`"" -WorkingDirectory $Dir
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $trigger.Delay = 'PT30S'   # give Windows 30 seconds to start up first
    # S4U = runs even when nobody is logged in, without storing your Windows password.
    $principal = New-ScheduledTaskPrincipal -UserId $User -LogonType S4U -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
      -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
      -Description 'Meme coin paper-trading bot (pretend money). Starts with Windows. Turn off: autostart-off.bat in the bot folder.' -Force | Out-Null
    Start-ScheduledTask -TaskName $TaskName
    Write-Host ""
    Write-Host "DONE: the bot now starts by itself whenever Windows starts, and restarts itself if it crashes."
    Write-Host "It is starting in the background now. Open http://localhost:3000 in your browser in about a minute."
    Write-Host "(If the bot is also open in a window from start.bat, close that window; the background one takes over within a minute.)"
  } elseif ($Mode -eq 'Off') {
    Stop-Bot
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Write-Host ""
    Write-Host "DONE: automatic start is OFF and the background bot is stopped."
    Write-Host "To run the bot by hand again, double-click start.bat."
  } else {
    Stop-Bot
    Write-Host ""
    Write-Host "DONE: the background bot is stopped. It starts again the next time Windows starts"
    Write-Host "(or double-click autostart-on.bat to start it now; autostart-off.bat to stop the automatic start)."
  }
} catch {
  Write-Host ""
  Write-Host "SOMETHING WENT WRONG: $($_.Exception.Message)"
  Start-Sleep -Seconds 15
  exit 1
}
Start-Sleep -Seconds 8
