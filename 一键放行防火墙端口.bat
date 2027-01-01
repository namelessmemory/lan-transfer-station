@echo off
chcp 65001 >nul
title 放行局域网速传站防火墙端口
cd /d "%~dp0"

net session >nul 2>&1
if errorlevel 1 (
    echo [提示] 正在请求管理员权限以添加 Windows 防火墙入站规则...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b
)

set "PORT=8899"
if exist "config.json" (
    for /f "usebackq delims=" %%i in (`powershell -NoProfile -Command "(Get-Content -Raw -Encoding UTF8 'config.json' | ConvertFrom-Json).port"`) do (
        set "PORT=%%i"
    )
)

echo [配置] 正在为 TCP 端口 %PORT% 添加防火墙放行规则（专用/公用网络）...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
    "$ruleName = 'LocalTransferPlatform-TCP';" ^
    "Remove-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue;" ^
    "New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow -Protocol TCP -LocalPort %PORT% -Profile Private,Public | Out-Null;" ^
    "Write-Host '[成功] 已放行 TCP 端口 %PORT%！' -ForegroundColor Green"

echo.
echo 现在换任何 Wi-Fi 都不会被 Windows 防火墙拦截该端口。
pause
