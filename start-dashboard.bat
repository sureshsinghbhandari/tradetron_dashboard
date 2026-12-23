@echo off
rem Starts the Tradetron P&L dashboard and opens it in your browser.
rem   start-dashboard.bat           asks what to do:
rem                                   1  Build and restart: check the code, stop the running dashboard, start the latest version
rem                                   2  Just start: start it, or open it if it is already running
rem   start-dashboard.bat restart   option 1 without asking
rem   start-dashboard.bat start     option 2 without asking
rem   start-dashboard.bat vercel    option 4 without asking: copy accounts.json for the Vercel setting
rem   Add "demo" for made-up demo data, e.g.  start-dashboard.bat demo restart
rem   Run "set TT_NO_BROWSER=1" first to start without opening the browser.
rem Close this window (or press Ctrl+C) to stop the dashboard.
setlocal
cd /d "%~dp0"
title Tradetron Dashboard server

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install Node.js 22.9 or newer from https://nodejs.org and try again.
  pause
  exit /b 1
)

set "ACTION="
set "MODE="
for %%a in (%*) do (
  if /i "%%~a"=="demo" set "MODE=--demo"
  if /i "%%~a"=="restart" set "ACTION=restart"
  if /i "%%~a"=="start" set "ACTION=start"
  if /i "%%~a"=="vercel" set "ACTION=vercel"
)
if not defined MODE if not exist "accounts.json" (
  echo accounts.json was not found, so the demo is starting instead.
  echo Copy accounts.example.json to accounts.json and add your Developer API keys to see your accounts.
  echo.
  set "MODE=--demo"
)

set "PORT_NUM=4300"
for /f "usebackq delims=" %%p in (`node -e "try{const c=JSON.parse(require('fs').readFileSync('accounts.json','utf8'));console.log(Number(c.port)||4300)}catch(e){console.log(4300)}"`) do set "PORT_NUM=%%p"
set "PORT=%PORT_NUM%"
set "URL=http://127.0.0.1:%PORT_NUM%/"
rem sign-in is on when an account has a "username": then there is no page at the address above,
rem so the browser is not opened; each person opens their own page
set "SIGNIN="
if not defined MODE for /f "usebackq delims=" %%s in (`node -e "try{const c=JSON.parse(require('fs').readFileSync('accounts.json','utf8'));if((c.accounts||[]).some(a=>a&&a.enabled!==false&&a.username!=null&&a.username!==''))console.log(1)}catch(e){}"`) do set "SIGNIN=%%s"
set /a ALT_PORT=PORT_NUM+10

if defined ACTION goto do_%ACTION%
echo.
echo   Tradetron dashboard
echo.
echo   1  Build and restart   check the code, stop the running dashboard, start the latest version
echo   2  Just start          start it, or open it if it is already running
echo   3  Set a password      for one person's page, when accounts have a "username"
echo   4  Copy for Vercel     copy accounts.json to the clipboard, ready to paste into the Vercel setting
echo.
choice /c 1234 /n /m "Press 1, 2, 3 or 4: "
if errorlevel 4 goto do_vercel
if errorlevel 3 goto do_password
if errorlevel 2 goto do_start
goto do_restart

:do_vercel
echo.
node scripts\vercel-copy.js
echo.
pause
exit /b 0

:do_password
echo.
node scripts\set-password.js
echo.
pause
exit /b 0

:do_restart
echo.
echo Checking the code (takes a few seconds)...
if not exist ".cache" mkdir ".cache"
node --check public\app.js > ".cache\check.log" 2>&1 && node --test --test-reporter=dot test/*.test.js >> ".cache\check.log" 2>&1
if errorlevel 1 goto check_failed
echo The check passed.
node scripts\running.js %PORT_NUM% --stop
if errorlevel 11 goto port_busy
if errorlevel 1 goto stop_failed
goto launch

:do_start
node scripts\running.js %PORT_NUM%
if errorlevel 11 goto port_busy
if errorlevel 10 goto already_running
goto launch

:check_failed
type ".cache\check.log"
echo.
echo The check failed, so nothing was restarted: a dashboard that is already running keeps going.
echo Fix the problem above, or choose 2 (Just start) to start without the check.
pause
exit /b 1

:already_running
echo It keeps running the code it was started with. To load the latest code, choose 1 (Build and restart).
if defined SIGNIN echo Sign-in is on: open your own page, http://127.0.0.1:%PORT_NUM%/u/^<your name^>/
if not defined TT_NO_BROWSER if not defined SIGNIN start "" "%URL%"
echo This window closes in 10 seconds.
timeout /t 10 >nul 2>nul
exit /b 0

:port_busy
echo Close that program, or set "port" in accounts.json to a free port such as %ALT_PORT%, then try again.
pause
exit /b 1

:stop_failed
pause
exit /b 1

:launch
echo.
rem open the browser a moment after the server starts
if not defined TT_NO_BROWSER if not defined SIGNIN start "" /b cmd /c "timeout /t 3 /nobreak >nul & start "" %URL%"
set "ENVFLAG="
if exist ".env" set "ENVFLAG=--env-file=.env"
rem the full path lets bat-launcher.hta recognise (and stop) this copy too
node %ENVFLAG% "%~dp0server.js" %MODE%
echo.
echo The dashboard has stopped.
pause
