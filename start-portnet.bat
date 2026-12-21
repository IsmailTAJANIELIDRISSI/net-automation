@echo off
rem ==========================================================================
rem  MedAfrica - PortNet automation launcher
rem  Double-click (or a desktop shortcut to this file) to start the app.
rem   1. goes to the app folder (the folder of this .bat)
rem   2. pulls the latest version of the CURRENT git branch (main, brahim, ...)
rem   3. runs "npm install" only if the dependencies changed
rem   4. starts Vite + Electron (same as "npm run dev", without pulling twice)
rem ==========================================================================
setlocal
cd /d "%~dp0"

set "BRANCH=?"
for /f "delims=" %%b in ('git rev-parse --abbrev-ref HEAD 2^>nul') do set "BRANCH=%%b"
title MedAfrica PortNet [%BRANCH%]

echo.
echo  ==============================================
echo    MedAfrica PortNet - branche : %BRANCH%
echo    Dossier : %CD%
echo  ==============================================
echo.

rem --- Already running? (Vite port busy -> a second launch would fail) ---
set "PORT=5173"
for /f "tokens=2 delims==" %%p in ('findstr /b /c:"VITE_PORT=" .env 2^>nul') do set "PORT=%%p"
netstat -ano | findstr /r /c:":%PORT% .*LISTENING" >nul
if not errorlevel 1 (
  echo  [!] L'application semble deja ouverte ^(port %PORT% occupe^).
  echo      Fermez l'autre fenetre MedAfrica puis relancez.
  echo.
  pause
  exit /b 1
)

rem --- Pull the current branch (skipped automatically if local changes) ---
set "LOCK_BEFORE="
for /f %%h in ('git rev-parse HEAD:package-lock.json 2^>nul') do set "LOCK_BEFORE=%%h"
call npm run --silent autopull
set "LOCK_AFTER="
for /f %%h in ('git rev-parse HEAD:package-lock.json 2^>nul') do set "LOCK_AFTER=%%h"

rem --- Install dependencies only when needed ---
if not exist "node_modules\" goto install
if not "%LOCK_BEFORE%"=="%LOCK_AFTER%" goto install
goto run

:install
echo.
echo  [i] Dependances modifiees - npm install en cours...
call npm install --no-save --no-audit --no-fund
if errorlevel 1 (
  echo  [!] npm install a echoue. Voir les messages ci-dessus.
  pause
  exit /b 1
)

:run
echo.
echo  [i] Demarrage de l'application...
echo.
rem --ignore-scripts skips "predev" (auto-pull already done above) but still runs "dev"
call npm run dev --ignore-scripts
if errorlevel 1 (
  echo.
  echo  [!] L'application s'est arretee avec une erreur. Voir les messages ci-dessus.
  pause
)
endlocal
