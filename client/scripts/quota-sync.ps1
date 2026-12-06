# 免费额度自动同步：claim → publish → push(165/43)
# 需要：本机 Chrome 已登录、srvprice-client bridge 在 8791、srv-vault 可用。
$ErrorActionPreference = 'Continue'
$root = Split-Path $PSScriptRoot -Parent
$node = if ($env:SRVPRICE_NODE) { $env:SRVPRICE_NODE } else { 'node' }
$canon = Join-Path $env:LOCALAPPDATA 'srvprice-client\free-quotas.canonical.json'
$reminders = Join-Path $env:LOCALAPPDATA 'srvprice-client\free-quota-reminders.json'
$log = Join-Path $env:LOCALAPPDATA 'srvprice-client\quota-sync.log'
New-Item -ItemType Directory -Force (Split-Path $log) | Out-Null
New-Item -ItemType File -Force $log | Out-Null
try { icacls $log /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null } catch {}

function Log($m) { "[$(Get-Date -Format o)] $m" | Out-File -Append -Encoding utf8 $log }

$failed = 0
$env:SRVPRICE_CLIENT_PORT = '8791'

# 提醒邮件：从 srvprice 现有 .env 读取 SMTP_PASS_B64（Aliyun 企业邮箱），只进环境变量，不写入新文件
$smtpEnv = if ($env:SRVPRICE_SMTP_ENV) { $env:SRVPRICE_SMTP_ENV } else { 'C:\project\srvprice-jxz-20261106\work\srvprice\.env' }
Log ("smtp_env path=" + $smtpEnv + " exists=" + (Test-Path $smtpEnv))
if (Test-Path $smtpEnv) {
  # 多段 SMTP 配置时取最后一条「非空」的 Base64；空值/坏值不能覆盖后面的有效值。
  $vals = Get-Content $smtpEnv | Where-Object { $_ -match '^SMTP_PASS_B64=' } |
    ForEach-Object { ($_ -replace '^SMTP_PASS_B64=', '').Trim() } |
    Where-Object { $_ }
  $b64 = $vals | Select-Object -Last 1
  if ($b64) {
    try {
      $env:SRVPRICE_SMTP_PASS = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))
      Log ("smtp_pass_set len=" + $env:SRVPRICE_SMTP_PASS.Length)
    } catch {
      Log ("smtp_pass_decode_failed: " + $_.Exception.Message)
    }
  } else {
    Log 'smtp_pass_missing: SMTP_PASS_B64 为空'
  }
} else {
  Log 'smtp_env_missing'
}

Log '==== start ===='

& $node "$root\bin\srvprice-client.js" quota claim --all *>> $log
$code = $LASTEXITCODE
Log ("claim exit " + $code)
if ($code -ne 0) { $failed = 1 }

# TokenHub：全选领取（已领过的模型为 no-op，新上架免费模型会自动补领）
& $node "$root\bin\srvprice-client.js" quota claim --vendor tokenhub --all-models *>> $log
$code = $LASTEXITCODE
Log ("tokenhub claim exit " + $code)
if ($code -ne 0) { $failed = 1 }

& $node "$root\bin\srvprice-client.js" quota publish --out $canon *>> $log
$code = $LASTEXITCODE
Log ("publish exit " + $code)
if ($code -ne 0) { $failed = 1 }

& $node "$root\bin\srvprice-client.js" quota reminders --days 30 --out $reminders --notify *>> $log
$code = $LASTEXITCODE
Log ("reminders exit " + $code)
if ($code -ne 0) { $failed = 1 }

& $node "$root\bin\srvprice-client.js" quota push --out $canon --target all *>> $log
$code = $LASTEXITCODE
Log ("push exit " + $code)
if ($code -ne 0) { $failed = 1 }

Log '==== end ===='
if ($failed -ne 0) { exit 1 }
