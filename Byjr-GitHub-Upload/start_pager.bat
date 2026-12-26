@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ==========================================
echo   جاري تشغيل خادم تطبيق بيجر (Pager)
echo   افتح المتصفح على: http://localhost:8080
echo ==========================================
python -m uvicorn backend.main:app --host 0.0.0.0 --port 8080
pause
