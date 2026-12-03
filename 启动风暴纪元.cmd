@echo off
setlocal
chcp 65001 >nul
pushd "%~dp0" || exit /b 1
set "PYTHONUTF8=1"
set "ATLAS_PYTHON="

where py.exe >nul 2>&1
if errorlevel 1 goto findPython
py.exe -3 -c "import sys; sys.exit(sys.version_info < (3, 8))" >nul 2>&1
if errorlevel 1 goto findPython
py.exe -3 -u "source\scripts\serve-local.py"
goto finish

:findPython
for /f "delims=" %%P in ('where python.exe 2^>nul ^| findstr /i /v /l /c:"\Microsoft\WindowsApps\python.exe"') do if not defined ATLAS_PYTHON set "ATLAS_PYTHON=%%P"
if not defined ATLAS_PYTHON goto missing
"%ATLAS_PYTHON%" -c "import sys; sys.exit(sys.version_info < (3, 8))" >nul 2>&1
if errorlevel 1 goto missing
"%ATLAS_PYTHON%" -u "source\scripts\serve-local.py"
goto finish

:missing
echo 未找到 Python 3.8 或更新版本。
echo 请安装 Python 后重新打开本脚本，或在当前目录用 Node.js 和 npm 运行
echo   npx --yes http-server . -a 127.0.0.1 -p 8000
echo 然后打开 http://127.0.0.1:8000/dist/ 。如果端口已占用，可将 8000 改为 8001。
if not "%STORM_ATLAS_NO_OPEN%"=="1" pause
popd
exit /b 1

:finish
set "ATLAS_EXIT=%ERRORLEVEL%"
if not "%ATLAS_EXIT%"=="0" if not "%STORM_ATLAS_NO_OPEN%"=="1" pause
popd
exit /b %ATLAS_EXIT%
