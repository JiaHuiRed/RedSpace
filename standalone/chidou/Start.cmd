@echo off
setlocal
pushd "%~dp0" || exit /b 1
set "runtime=node_modules\electron\dist\electron.exe"
if exist "%runtime%" goto desktop
if not exist "export.cjs" goto browser
if not exist "..\..\packages\desktop\package.json" goto browser
set "runtime=..\..\packages\desktop\node_modules\electron\dist\electron.exe"
if exist "%runtime%" goto desktop
set "runtime=..\..\node_modules\electron\dist\electron.exe"
if exist "%runtime%" goto desktop
:browser
echo Electron not found. Starting offline play. See README.md for desktop setup.
start "" "%CD%\index.html"
popd
exit /b
:desktop
start "" "%runtime%" "%CD%"
popd
