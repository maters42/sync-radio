@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist node_modules (
  echo Устанавливаю зависимости...
  call npm install
)
if not exist .env (
  if exist .env.example copy .env.example .env >nul
)
echo.
echo Запускаю Sync Radio с публичным доступом.
echo Ссылку для друзей увидите ниже (https://....trycloudflare.com)
echo Остановить — Ctrl+C
echo.
node scripts/tunnel.js
pause
