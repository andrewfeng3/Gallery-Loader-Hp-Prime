@echo off
setlocal EnableExtensions
rem ===========================================================================
rem  run.bat - Windows equivalent of "make install" + "make web".
rem
rem    run.bat            install deps, then launch the web loader (default)
rem    run.bat install    install deps only
rem    run.bat convert    install deps, convert pdfs\ -> output\, then launch
rem    run.bat web        launch the web loader only (skip install)
rem    run.bat help       show this list
rem
rem  Port override:  set PORT=4174 && run.bat
rem ===========================================================================

cd /d "%~dp0"

set "ACTION=%~1"
if "%ACTION%"=="" set "ACTION=all"
if /i "%ACTION%"=="help" goto :usage
if /i "%ACTION%"=="-h" goto :usage
if /i "%ACTION%"=="/?" goto :usage

if not defined PORT set "PORT=4173"

set "VENV_PY=%CD%\.venv\Scripts\python.exe"

if /i "%ACTION%"=="web" goto :web
if /i "%ACTION%"=="install" goto :install
if /i "%ACTION%"=="convert" goto :install
if /i "%ACTION%"=="all" goto :install
echo Unknown option: %ACTION%
goto :usage

rem ---------------------------------------------------------------------------
rem  Install: Python deps into .venv (uv preferred, venv + pip as fallback)
rem ---------------------------------------------------------------------------
:install
echo.
echo === Installing dependencies ===

where uv >nul 2>&1
if errorlevel 1 goto :pip_install

echo Using uv to sync Python dependencies...
uv sync
if errorlevel 1 (
    echo [X] "uv sync" failed.
    goto :fail
)
goto :after_python

:pip_install
echo uv not found - falling back to venv + pip.
echo     Tip: install uv from https://astral.sh/uv for much faster syncs.

set "BASE_PY="
where py >nul 2>&1 && set "BASE_PY=py -3"
if not defined BASE_PY (
    where python >nul 2>&1 && set "BASE_PY=python"
)
if not defined BASE_PY (
    echo [X] Python 3.10+ not found on PATH. Install it: https://www.python.org/downloads/
    goto :fail
)

if not exist ".venv\Scripts\python.exe" (
    echo Creating virtual environment in .venv ...
    %BASE_PY% -m venv .venv
    if errorlevel 1 (
        echo [X] Could not create the .venv virtual environment.
        goto :fail
    )
)

echo Installing requirements.txt ...
"%VENV_PY%" -m pip install --upgrade pip
"%VENV_PY%" -m pip install -r requirements.txt
if errorlevel 1 (
    echo [X] pip install failed.
    goto :fail
)

:after_python
if not exist "%VENV_PY%" (
    echo [X] Expected interpreter missing: %VENV_PY%
    goto :fail
)

rem The web server hard-codes the POSIX venv layout (.venv/bin/python), so mirror
rem the interpreter there. CreateProcess appends .exe, and the pyvenv.cfg one level
rem up still marks the venv, so the copy behaves like the real venv Python.
if not exist ".venv\bin" mkdir ".venv\bin"
copy /y ".venv\Scripts\python.exe" ".venv\bin\python.exe" >nul
if exist ".venv\Scripts\pythonw.exe" copy /y ".venv\Scripts\pythonw.exe" ".venv\bin\pythonw.exe" >nul
for %%F in (.venv\Scripts\python*.dll) do copy /y "%%F" ".venv\bin\" >nul 2>&1

rem Working directories the converter and the web uploader expect.
for %%D in (pdfs images output gallery-web\uploads) do if not exist "%%D" mkdir "%%D"

where node >nul 2>&1
if errorlevel 1 (
    echo [warn] Node 18+ is required to run the web app. Get it: https://nodejs.org/
) else (
    for /f "delims=" %%V in ('node --version') do echo [OK] Node %%V found - web app ready.
)

echo [OK] Dependencies installed.
if /i "%ACTION%"=="install" goto :done
if /i "%ACTION%"=="convert" goto :convert
goto :web

rem ---------------------------------------------------------------------------
rem  Convert every PDF in pdfs\ to slide images in output\  (same as "make run")
rem ---------------------------------------------------------------------------
:convert
echo.
echo === Converting PDFs in pdfs\ to output\ ===
"%VENV_PY%" pdf_to_png_pages.py
if errorlevel 1 (
    echo [X] Conversion failed.
    goto :fail
)
goto :web

rem ---------------------------------------------------------------------------
rem  Launch the Gallery web loader  (same as "make web")
rem ---------------------------------------------------------------------------
:web
where node >nul 2>&1
if errorlevel 1 (
    echo [X] Node 18+ is required to run the web app. Get it: https://nodejs.org/
    goto :fail
)

call :disclaimer

echo.
echo Freeing port %PORT% if busy...
for /f "tokens=5" %%P in ('netstat -ano -p tcp ^| findstr /r /c:":%PORT% .*LISTENING"') do (
    if not "%%P"=="0" taskkill /f /pid %%P >nul 2>&1
)

echo Starting Gallery web loader on http://localhost:%PORT% ...
start "" /min cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:%PORT%"
node gallery-web\server.js
goto :done

rem ---------------------------------------------------------------------------
rem  Folder-tag disclaimer shown before the panel starts
rem ---------------------------------------------------------------------------
:disclaimer
echo.
echo   ------------------------------------------------------------------------
echo    DISCLAIMER: Gallery.hpappdir must be marked with a folder COLOR TAG
echo   ------------------------------------------------------------------------
echo    The panel finds the *correct* Gallery.hpappdir by its colored tag
echo    - on macOS via Spotlight: mdfind ... kMDItemUserTags. An untagged
echo    folder is invisible to that lookup.
echo.
echo    Tag it with any standard color:
echo      Red, Orange, Yellow, Green, Blue, Purple, Gray
echo.
echo    Untagged, "Send to Calculator" falls back to guessing the folder with
echo    the most images - which may be the wrong copy.
echo.
echo    On Windows: Finder color tags do not exist, so the tag lookup and the
echo    Connectivity Kit hand-off are unavailable - do the final drag by hand.
echo   ------------------------------------------------------------------------
goto :eof

rem ---------------------------------------------------------------------------
:usage
echo.
echo Usage: run.bat [all ^| install ^| convert ^| web ^| help]
echo.
echo   all       (default) install dependencies, then launch the web loader
echo   install   install dependencies only
echo   convert   install, convert pdfs\ to output\, then launch the web loader
echo   web       launch the web loader only
echo   help      show this message
echo.
echo Set a different port with:  set PORT=4174 ^&^& run.bat
goto :done

:fail
echo.
echo Aborted.
endlocal
exit /b 1

:done
endlocal
exit /b 0
