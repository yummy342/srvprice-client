# 免费额度提醒通知渠道

## 当前使用（2026-12-04）

- 渠道：**阿里云企业邮箱** `smtp.qiye.aliyun.com:465`（SSL，`postmaster@gladec.cn`）
- 配置：`%LOCALAPPDATA%\srvprice-client\reminder-channel.json`（`pass_env=SRVPRICE_SMTP_PASS`，密码不写文件）
- 每日 sync 从 srvprice 现有 `.env` 读取 `SMTP_PASS_B64` 注入环境变量，再执行 `quota reminders --notify`
- 465 隐式 SSL 用 **Python `smtplib.SMTP_SSL`**（.NET SmtpClient 只支持 STARTTLS）；本机需有 `python`
- 收件人当前是 `postmaster@gladec.cn`（可改 `to`，支持数组）

> Utah 邮件服务器已退役；Sohu 那组 SMTP 是旧配置，未使用。

每日 `quota-sync` 会执行：

```bash
node bin/srvprice-client.js quota reminders --days 30 --notify
```

配置文件默认 `%LOCALAPPDATA%\srvprice-client\reminder-channel.json`，也可用 `SRVPRICE_REMINDER_CONFIG` 指定。无配置时只落 `free-quota-reminders.json`，不发送。

## 企业微信群机器人（推荐）

```json
{
  "type": "webhook",
  "format": "wecom",
  "url": "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xxx"
}
```

## 飞书群机器人

```json
{
  "type": "webhook",
  "format": "feishu",
  "url": "https://open.feishu.cn/open-apis/bot/v2/hook/xxx"
}
```

## Telegram

```json
{
  "type": "webhook",
  "format": "telegram",
  "url": "https://api.telegram.org/bot<TOKEN>/sendMessage",
  "chat_id": "123456789"
}
```

## ServerChan / PushPlus

```json
{ "type": "webhook", "format": "serverchan", "url": "https://sctapi.ftqq.com/<KEY>.send" }
```

```json
{ "type": "webhook", "format": "pushplus", "url": "https://www.pushplus.plus/send", "token": "<TOKEN>" }
```

## 邮件 SMTP

```json
{
  "type": "smtp",
  "host": "smtp.example.com",
  "port": 587,
  "user": "noreply@example.com",
  "pass_env": "SRVPRICE_SMTP_PASS",
  "from": "noreply@example.com",
  "to": "you@example.com"
}
```

密码不写进 JSON：设置环境变量 `SRVPRICE_SMTP_PASS`（或 `pass_env` 指向的环境变量）。`ssl: true` 表示隐式 SSL；587 STARTTLS 用默认 `false`。

> 提醒只在有到期项时发送（30 天内）；无到期项不会打扰。
