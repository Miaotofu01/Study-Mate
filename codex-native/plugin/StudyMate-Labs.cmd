@echo off
setlocal DisableDelayedExpansion
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -File "%~dp0sm.ps1" reader --labs
set "result=%errorlevel%"
if not "%result%"=="0" pause
exit /b %result%
