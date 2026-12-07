@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist node_modules (
  echo Устанавливаю зависимости...
  call npm install
)
if not exist .env (
  if exist .env.example copy .env.example .env >nul
  echo Создан файл .env — впишите туда DISCORD_TOKEN, если нужен бот.
)
echo.
echo Запускаю Sync Radio: http://localhost:3000
echo Остановить — Ctrl+C
echo.
start "" http://localhost:3000
node server/index.js
pause
