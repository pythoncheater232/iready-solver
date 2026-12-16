@echo off
:: i-Ready Solver — Windows setup (10 / 11)
:: Installs dependencies, creates .env from the example, and launches the app.
::
:: Run: double-click setup.bat, or open PowerShell/CMD in this folder and type:
::     setup.bat

echo ========================================
echo  i-Ready Solver — Windows Setup
echo ========================================
echo.

:: Check that Node.js is available
where node >nul 2>&1
if errorlevel 1 (
    echo ERROR: Node.js is not installed or not on your PATH.
    echo       Download and install it from https://nodejs.org/ then re-run this script.
    echo.
    pause
    exit /b 1
)

echo [1/3] Installing dependencies (npm install) ...
npm install
if errorlevel 1 (
    echo ERROR: npm install failed. See the output above.
    echo.
    pause
    exit /b 1
)

echo.
echo [2/3] Creating .env from .env.example ...
if not exist .env (
    copy .env.example .env >nul
    echo   .env created — edit it with your AI key before launching.
) else (
    echo   .env already exists — left unchanged.
)

echo.
echo [3/3] Launching i-Ready Solver ...
echo   (Close this window to stop the app.)
echo.
npm start

:: Keep the window open if npm start exits, so you can read any error.
echo.
echo The app has closed.
pause
