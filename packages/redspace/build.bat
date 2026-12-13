@echo off
call bun "%~dp0..\..\script\check-version-consistency.ts"
if %errorlevel% neq 0 (
    pause
    exit /b %errorlevel%
)
cd /d "%~dp0"
call bun run build -- --skip-embed-web-ui 2>&1
if %errorlevel% neq 0 (
    pause
    exit /b %errorlevel%
)
echo Done.
pause
