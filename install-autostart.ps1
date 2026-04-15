# Hermes 代理开机自启动安装脚本
# 以管理员身份运行此脚本

$TaskName = "HermesAnthropicProxy"
$NodePath = (Get-Command node).Source
$ScriptPath = "C:\Users\58226\hermes-proxy\index.js"

$Action = New-ScheduledTaskAction `
    -Execute $NodePath `
    -Argument "`"$ScriptPath`"" `
    -WorkingDirectory "C:\Users\58226\hermes-proxy"

$Trigger = New-ScheduledTaskTrigger -AtLogon -User $env:USERNAME

$Settings = New-ScheduledTaskSettingsSet `
    -ExecutionTimeLimit 0 `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1)

$Principal = New-ScheduledTaskPrincipal `
    -UserId $env:USERNAME `
    -LogonType Interactive `
    -RunLevel Limited

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $Action `
    -Trigger $Trigger `
    -Settings $Settings `
    -Principal $Principal `
    -Force

Write-Host "已创建计划任务: $TaskName"
Write-Host "代理将在登录时自动启动"
