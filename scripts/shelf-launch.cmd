@echo off
setlocal
rem My-BookShelf bookshelf launcher - thin wrapper around shelf-launch.ps1
rem Exit codes: 0 ready (started or reused) / 1 port 8752 taken by someone else / 2 start timeout

set "SCRIPT_DIR=%~dp0"
set "PS1=%SCRIPT_DIR%shelf-launch.ps1"

if not exist "%PS1%" (
  echo [shelf-launch] missing script: "%PS1%" 1>&2
  exit /b 2
)

rem Prefer PowerShell 7 (pwsh); fall back to Windows PowerShell 5.1.
rem A stale WindowsApps alias can exist without being runnable, so probe the real major version.
where pwsh.exe >nul 2>nul
if errorlevel 1 goto :use_51
set "PWSH_MAJOR="
for /f "delims=" %%v in ('pwsh.exe -NoProfile -NonInteractive -Command "Write-Output $PSVersionTable.PSVersion.Major" 2^>nul') do set "PWSH_MAJOR=%%v"
if not defined PWSH_MAJOR goto :use_51
if %PWSH_MAJOR% GEQ 6 goto :use_pwsh
goto :use_51

:use_pwsh
set "PS_EXE=pwsh.exe"
goto :run

:use_51
set "PS_EXE=powershell.exe"

:run

"%PS_EXE%" -NoProfile -ExecutionPolicy Bypass -File "%PS1%"
exit /b %ERRORLEVEL%
