@echo off
rem Shared home sync: called by packages/redspace/build.bat and packages/desktop/build-and-package.bat
rem Now only syncs community/shared files. Personal files (souls/memory/MEMORY.md) live in ~/.redcode/
rem and come from the user's private redcode-private repo.
rem 260805 source dir renamed .opencode -> seed: it was never loaded as project config
rem (the engine only scans .redcode), it is staging/seed material - the name now says so.
rem ASCII-only on purpose: cmd.exe reads .bat in the OEM codepage, UTF-8 comments would corrupt parsing
cd /d "%~dp0.."
call bun run script/check-version-consistency.ts
if %errorlevel% neq 0 exit /b %errorlevel%
if not exist "%USERPROFILE%\.redcode" mkdir "%USERPROFILE%\.redcode" >nul 2>&1
if errorlevel 1 exit /b 1
echo [sync] shared config/skills to %USERPROFILE%\.redcode

rem hub injector: merge template into ~/.redcode/redcode.jsonc (user keys preserved, new template keys added)
call bun run script/merge-home-config.ts
if errorlevel 1 exit /b 1

rem global skills: 261208 authority splits by name. The 13 built-in skills moved to this
rem repo's seed (the private repo no longer tracks them), so for those names home is a build
rem artifact: mirror every seed skill directory over its home counterpart, including files
rem deleted from seed. Skills that live only in home (bump-version, config-edit, new-project,
rem officecli, redgd, run-redcode, technical-documentation) are untouched. Edit a built-in
rem skill in seed and run this script; editing the home copy loses on the next build.
if not exist "%USERPROFILE%\.redcode\skill" mkdir "%USERPROFILE%\.redcode\skill" >nul 2>&1
if errorlevel 1 exit /b 1
if exist "seed\skill" (
  for /d %%S in (seed\skill\*) do (
    robocopy "%%S" "%USERPROFILE%\.redcode\skill\%%~nxS" /MIR /NFL /NDL /NJH /NJS /NP >nul
    rem robocopy exit codes 0-7 are success, 8+ is failure.
    if errorlevel 8 exit /b 1
  )
)

rem global commands: seed\command is the source of truth for the 12 built-in commands
rem (261208, same split as skills). Copy each seed file over its home copy on every run.
rem Files that exist only in home (private commands) are kept, never deleted.
if not exist "%USERPROFILE%\.redcode\command" mkdir "%USERPROFILE%\.redcode\command" >nul 2>&1
if errorlevel 1 exit /b 1
if exist "seed\command" (
  for %%F in (seed\command\*) do (
    copy /y "%%F" "%USERPROFILE%\.redcode\command\%%~nxF" >nul
    if errorlevel 1 exit /b 1
  )
)

rem Retire only names recorded by earlier successful seed syncs; custom home resources stay.
call bun run script/sync-home-manifest.mjs
if errorlevel 1 exit /b 1

rem global native tools: repo staging -> ~/.redcode/tool (engine scans {tool,tools}/*.{js,ts}).
rem Selective copy on purpose, same reason as seed\plugins below: the other files in seed\tool are
rem upstream CI helpers (they read ISSUE_NUMBER and import @redcode-ai/plugin, which does not
rem resolve from ~/.redcode/tool). registry.ts imports every match via Effect.promise with no
rem per-file recovery, so one unloadable file takes down the whole tool table. Do not mirror the dir.
if not exist "%USERPROFILE%\.redcode\tool" mkdir "%USERPROFILE%\.redcode\tool" >nul 2>&1
if errorlevel 1 exit /b 1
if exist "seed\tool\sqlite.ts" copy /y "seed\tool\sqlite.ts" "%USERPROFILE%\.redcode\tool\sqlite.ts" >nul
if errorlevel 1 exit /b 1

rem 260828 no agent seeding on purpose: the two built-in subagents (explore/execute) are
rem defined in packages/redspace/src/agent/definition/*.md and inlined at BUILD time. Seeding a
rem byte-identical copy into ~/.redcode/agent/ would make ConfigAgent.load append the same flat
rem whitelist AFTER the user's global permission - findLast then voids both that and the engine's
rem external_directory patch. See docs/plans/agent-roles-plan.md, correction 9. Hand-written agent md
rem in ~/.redcode/agent/ still works; we just no longer ship one.

rem global scripts: repo staging -> ~/.redcode/scripts (called by slash commands, e.g. /recall)
rem 260904 cc split out so it can also be run on its own after a plain "git pull" -
rem this mirror used to be reachable only through a full build, and since the private
rem repo stopped tracking these scripts, pulling deletes them with nothing to put them back.
call "%~dp0sync-home-scripts.bat"
if errorlevel 1 exit /b 1

echo [sync] done
exit /b 0
