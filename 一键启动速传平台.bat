@echo off
chcp 65001 >nul
title 局域网速传站
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
    echo [错误] 未检测到 Node.js，请先安装 Node.js 后重试。
    pause
    exit /b 1
)

if not exist "node_modules\qrcode" (
    echo [提示] 首次运行，正在安装离线二维码依赖 qrcode ...
    call npm install
    if errorlevel 1 (
        echo [错误] 依赖安装失败，请检查网络或代理设置后重试。
        pause
        exit /b 1
    )
)

echo [启动] 正在启动局域网速传站...
node server.mjs

echo.
echo [提示] 服务已停止。
pause
