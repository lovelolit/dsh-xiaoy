# Kill stray xiaoy player-shell (悬浮窗) electron processes.
# Only main processes: command line contains player-shell and not --type=.
$killed = 0
Get-CimInstance Win32_Process -Filter "name='electron.exe'" | ForEach-Object {
    $cl = $_.CommandLine
    if ($cl -and $cl -like '*player-shell*' -and $cl -notlike '*--type=*') {
        try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop; $killed = $killed + 1 } catch { }
    }
}
Write-Output ("killed=" + $killed)
