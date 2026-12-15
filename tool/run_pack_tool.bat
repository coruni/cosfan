@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
set "SCRIPT=%~dp0pack_tool.py"

rem --- 1) 先试 py 启动器 ---
py -3 -c "import tkinter" >nul 2>&1
if %errorlevel%==0 (
  py -3 "%SCRIPT%"
  goto :end
)

rem --- 2) 逐个试 PATH 里的 python, 找带 tkinter 的那个 ---
for /f "delims=" %%P in ('where python 2^>nul') do (
  "%%P" -c "import tkinter" >nul 2>&1
  if !errorlevel!==0 (
    echo Skipping python without tkinter: %%P
  ) else (
    "%%P" "%SCRIPT%"
    goto :end
  )
)

echo.
echo [ERROR] No Python with tkinter found. Install Python with tkinter support.
pause

:end
endlocal
