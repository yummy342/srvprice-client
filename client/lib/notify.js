'use strict';

// 免费额度提醒的通知渠道：SMTP 邮件 或 IM webhook。
// 凭据不落参数字符串：SMTP 密码只走 env；配置文件默认放 %LOCALAPPDATA%。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REMINDER_TITLE = '免费额度提醒';

function configPath() {
  if (process.env.SRVPRICE_REMINDER_CONFIG) return process.env.SRVPRICE_REMINDER_CONFIG;
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'srvprice-client', 'reminder-channel.json');
}

function loadConfig(p) {
  const file = p || configPath();
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}

function formatText(reminders) {
  const items = (reminders && reminders.items) || [];
  if (!items.length) return `${REMINDER_TITLE}：暂无 30 天内的到期项。`;
  const lines = items.map((x) => {
    const state = x.type === 'expired' ? '已过期' : '到期';
    return `- ${state} ${x.vendor_display || x.vendor} ${String(x.expires_at).slice(0, 10)}（${x.days_left} 天）`;
  });
  return `${REMINDER_TITLE}（${items.length} 项）\n${lines.join('\n')}`;
}

function buildWebhookBody(format, cfg, text) {
  switch (String(format || 'generic').toLowerCase()) {
    case 'wecom': return { msgtype: 'text', text: { content: text } };
    case 'feishu': return { msg_type: 'text', content: { text } };
    case 'telegram': return { chat_id: cfg.chat_id || '', text };
    case 'serverchan': return { title: REMINDER_TITLE, desp: text };
    case 'pushplus': return { token: cfg.token || '', title: REMINDER_TITLE, content: text };
    case 'generic':
    default: return { text };
  }
}

async function sendWebhook(cfg, text) {
  const url = String(cfg.url || '');
  if (!url) return { ok: false, error: 'webhook url missing' };
  let target;
  try { target = new URL(url); } catch (_) { return { ok: false, channel: 'webhook', error: 'bad webhook url' }; }
  const local = ['localhost', '127.0.0.1', '::1'].includes(target.hostname);
  if (target.protocol !== 'https:' && !(target.protocol === 'http:' && local)) {
    return { ok: false, channel: 'webhook', error: 'webhook must be https' };
  }
  const body = buildWebhookBody(cfg.format, cfg, text);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
    let resp = '';
    try { resp = (await res.text()).slice(0, 300); } catch (_) {}
    if (!res.ok) return { ok: false, channel: 'webhook', error: `HTTP ${res.status} ${resp}` };
    return { ok: true, channel: 'webhook', format: cfg.format || 'generic' };
  } catch (e) {
    return { ok: false, channel: 'webhook', error: e.name === 'AbortError' ? 'timeout' : String(e.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

function sendSmtp(cfg, text) {
  if (cfg.pass) return { ok: false, channel: 'smtp', error: 'plaintext pass not allowed; use pass_env' };
  const pass = cfg.pass_env ? (process.env[cfg.pass_env] || '') : '';
  if (!cfg.host || !cfg.from || !cfg.to) return { ok: false, channel: 'smtp', error: 'host/from/to missing' };
  if (!pass) return { ok: false, channel: 'smtp', error: 'password missing (pass_env not set?)' };
  // 465 隐式 SSL 用 Python smtplib.SMTP_SSL（.NET SmtpClient 只支持 STARTTLS）
  const script = [
    'import os, smtplib',
    'from email.message import EmailMessage',
    'host=os.environ["SRVPRICE_SMTP_HOST"]; port=int(os.environ.get("SRVPRICE_SMTP_PORT","587"))',
    'ssl=os.environ.get("SRVPRICE_SMTP_SSL")=="1"; sec=os.environ.get("SRVPRICE_SMTP_SECURITY","")',
    'user=os.environ.get("SRVPRICE_SMTP_USER",""); pw=os.environ.get("SRVPRICE_SMTP_PASS","")',
    'msg=EmailMessage(); msg["From"]=os.environ["SRVPRICE_SMTP_FROM"]; msg["To"]=os.environ["SRVPRICE_SMTP_TO"]',
    'msg["Subject"]=os.environ.get("SRVPRICE_SMTP_SUBJECT","srvprice 免费额度提醒")',
    'msg.set_content(os.environ.get("SRVPRICE_SMTP_BODY",""))',
    's = smtplib.SMTP_SSL(host,port,timeout=20) if (ssl or sec=="ssl") else smtplib.SMTP(host,port,timeout=20)',
    'try:',
    '    if (not ssl) and sec=="starttls": s.starttls()',
    '    if user: s.login(user,pw)',
    '    s.send_message(msg)',
    'finally:',
    '    try: s.quit()',
    '    except Exception: pass'
  ].join('\n');
  const env = Object.assign({}, process.env, {
    SRVPRICE_SMTP_FROM: cfg.from,
    SRVPRICE_SMTP_TO: Array.isArray(cfg.to) ? cfg.to.join(',') : cfg.to,
    SRVPRICE_SMTP_HOST: cfg.host,
    SRVPRICE_SMTP_PORT: String(cfg.port || (cfg.ssl ? 465 : 587)),
    SRVPRICE_SMTP_USER: cfg.user || '',
    SRVPRICE_SMTP_PASS: pass,
    SRVPRICE_SMTP_SSL: cfg.ssl ? '1' : '0',
    SRVPRICE_SMTP_SECURITY: cfg.security || (cfg.ssl ? 'ssl' : 'starttls'),
    SRVPRICE_SMTP_SUBJECT: cfg.subject || 'srvprice ' + REMINDER_TITLE,
    SRVPRICE_SMTP_BODY: text
  });
  const py = process.env.SRVPRICE_PYTHON || 'python';
  const r = spawnSync(py, ['-c', script], { env, timeout: 30000, encoding: 'utf8' });
  if (r.error) return { ok: false, channel: 'smtp', error: String(r.error.message || r.error) };
  if (r.status !== 0) return { ok: false, channel: 'smtp', error: (r.stderr || '').trim().slice(-400) || `exit ${r.status}` };
  return { ok: true, channel: 'smtp' };
}

async function send(reminders, opts = {}) {
  if (!reminders || !reminders.count) return { ok: true, skipped: 'empty' };
  const cfg = opts.config || loadConfig(opts.configPath);
  if (!cfg) return { ok: true, skipped: 'no_channel_config', config: configPath() };
  const text = formatText(reminders);
  if (String(cfg.type) === 'smtp') return sendSmtp(cfg, text);
  return sendWebhook(cfg, text);
}

module.exports = { configPath, loadConfig, formatText, buildWebhookBody, send, sendSmtp, sendWebhook };
