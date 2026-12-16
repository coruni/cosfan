@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
set "SCRIPT=%~dp0pack_tool.py"
rem 支持: Telegram下载(telethon) / 拖拽 / 多选 / 压缩包解压 / 001重命名 / 去备注 / avif副本 / 双层7z+LZ4
rem 注意: Telegram 下载需要 telethon (已装在 Python315)

rem --- 0) 优先用已装 tkinter 的常见独立 Python ---
if exist "%LOCALAPPDATA%\Programs\Python\Python315\python.exe" (
  "%LOCALAPPDATA%\Programs\Python\Python315\python.exe" "%SCRIPT%"
  goto :end
)

rem --- 1) 再试 py 启动器 ---
py -3 -c "import tkinter" >nul 2>&1
if %errorlevel%==0 (
  py -3 "%SCRIPT%"
  goto :end
)

rem --- 2) 逐个试 PATH 里的 python, 找带 tkinter 的那个 ---
for /f "delims=" %%P in ('where python 2^>nul') do (
  "%%P" -c "import tkinter" >nul 2>&1
  if !errorlevel!==0 (
    "%%P" "%SCRIPT%"
    goto :end
  ) else (
    echo Skipping python without tkinter: %%P
  )
)

echo.
echo [ERROR] No Python with tkinter found. Install Python with tkinter support.
pause

:end
endlocal
