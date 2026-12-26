@echo off
chcp 65001 >nul
set JAVA_HOME=D:\Java17\jdk-17.0.21.1+2
set ANDROID_HOME=D:\AndroidSdk
set ANDROID_SDK_ROOT=D:\AndroidSdk
set NODE_OPTIONS=--use-system-ca
set PATH=C:\Program Files\nodejs;%JAVA_HOME%\bin;%PATH%

cd /d D:\Pager-App\web-capacitor
call npx.cmd cap sync android
python configure_android.py
cd android
call gradlew.bat assembleDebug bundleRelease --no-daemon
copy /Y app\build\outputs\apk\debug\app-debug.apk D:\Pager-App\Byjr-Pager.apk
copy /Y app\build\outputs\apk\debug\app-debug.apk D:\Pager-App\backend\releases\Byjr-Pager.apk
copy /Y app\build\outputs\bundle\release\app-release.aab D:\Pager-App\Byjr-GooglePlay.aab
echo.
echo ============================================
echo   تم بناء Byjr-Pager.apk و Byjr-GooglePlay.aab بنجاح!
echo ============================================
pause
