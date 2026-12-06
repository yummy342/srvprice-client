# 平台 CLI 集成安装包：按 data/platform-clis.json 安装缺失的官方 CLI。
# 用法:
#   powershell -ExecutionPolicy Bypass -File install-platform-clis.ps1 [-DryRun] [-Scripts] [-Only novita,silicon]
param(
  [switch]$DryRun,
  [switch]$Scripts,
  [string]$Only = ""
)
$ErrorActionPreference = "Continue"
$root = Split-Path $PSScriptRoot -Parent
$node = "node"
$argsList = @("$root\tools\install-platform-clis.js", "--install")
if ($DryRun) { $argsList += "--dry-run" }
if ($Scripts) { $argsList += "--scripts" }
if ($Only) { $argsList += "--only"; $argsList += $Only }
& $node @argsList
exit $LASTEXITCODE
