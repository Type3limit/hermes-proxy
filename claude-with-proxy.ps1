# 启动 Hermes 代理（如果未运行）并用代理启�?Claude Code

$proxyUrl = "http://localhost:5080"

# 检查代理是否已在运�?
$proxyRunning = $false
try {
    $resp = Invoke-WebRequest -Uri "$proxyUrl/health" -TimeoutSec 2 -ErrorAction Stop
    $proxyRunning = $resp.StatusCode -eq 200
} catch {}

if (-not $proxyRunning) {
    Write-Host "启动 Hermes 代理..." -ForegroundColor Cyan
    Start-Process -NoNewWindow powershell -ArgumentList "-Command", "node `"$PSScriptRoot\index.js`""
    Start-Sleep -Seconds 2
}

# 清除冲突�?token，设置代理环境变�?
Remove-Item Env:ANTHROPIC_AUTH_TOKEN -ErrorAction SilentlyContinue
$env:ANTHROPIC_BASE_URL = $proxyUrl
$env:ANTHROPIC_API_KEY  = "hermes-proxy-key"

Write-Host "代理: $proxyUrl" -ForegroundColor Green
Write-Host "启动 Claude Code..." -ForegroundColor Green
claude --enable-auto-mode @args
