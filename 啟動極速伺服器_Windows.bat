@echo off
chcp 65001 >nul
cd /d "%~dp0"
where python >nul 2>nul
if %errorlevel%==0 (
  python start_server.py
  goto :end
)
where py >nul 2>nul
if %errorlevel%==0 (
  py -3 start_server.py
  goto :end
)
echo [錯誤] 尚未安裝 Python 3。
echo 請至 https://www.python.org/downloads/ 安裝 Python 3，或使用 VS Code Live Server / Node 伺服器開啟。
pause
:end
