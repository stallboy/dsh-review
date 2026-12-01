@echo off
node "%~dp0scripts\deploy.ts" %*
exit /b %errorlevel%
