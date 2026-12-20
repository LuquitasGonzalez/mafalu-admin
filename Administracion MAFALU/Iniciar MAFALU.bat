@echo off
cd /d "%~dp0"
set PORT=3840
set URL=http://127.0.0.1:%PORT%
echo Iniciando Administracion MAFALU en %URL% ...
start "" "%URL%"
node server.js
pause
