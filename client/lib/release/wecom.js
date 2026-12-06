'use strict';

// 企业微信群机器人：markdown_v2 公告 + upload_media 文件（两步）。
// 限制：文件 20MB；20 条/分钟；media_id 3 天有效。

const fs = require('fs');
const path = require('path');
const { requestJson, requestMultipart } = require('./http');

const HOST = 'qyapi.weixin.qq.com';
const SEND_PATH = '/cgi-bin/webhook/send';
const UPLOAD_PATH = '/cgi-bin/webhook/upload_media';

function parseWebhook(url) {
  const u = new URL(String(url || ''));
  if (u.protocol !== 'https:' || u.hostname !== HOST || u.pathname !== SEND_PATH) {
    throw new Error('企业微信 webhook 必须是 https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...');
  }
  const key = u.searchParams.get('key') || '';
  if (!/^[A-Za-z0-9-]+$/.test(key)) throw new Error('企业微信 webhook key 不合法');
  return { key, url: u.toString() };
}

function sendUrl(w) {
  return `https://${HOST}${SEND_PATH}?key=${encodeURIComponent(w.key)}`;
}

function uploadUrl(w) {
  return `https://${HOST}${UPLOAD_PATH}?key=${encodeURIComponent(w.key)}&type=file`;
}

function byteLen(s) {
  return Buffer.byteLength(String(s || ''), 'utf8');
}

function clipBytes(s, maxBytes) {
  let v = String(s || '');
  if (byteLen(v) <= maxBytes) return v;
  while (byteLen(v) > maxBytes - 3 && v.length > 0) v = v.slice(0, -1);
  return v + '...';
}

function buildAnnouncement(info) {
  const lines = [];
  if (info.title && info.version) lines.push(`**${info.title} ${info.version}**`);
  else if (info.title) lines.push(`**${info.title}**`);
  for (const l of info.lines || []) if (l) lines.push(String(l));
  const links = [];
  if (info.releaseUrl) links.push(`[GitHub Release](${info.releaseUrl})`);
  if (info.npmUrl) links.push(`[npm](${info.npmUrl})`);
  if (links.length) lines.push(links.join(' · '));
  if (info.artifactName) {
    const size = info.artifactBytes ? `，${(info.artifactBytes / 1048576).toFixed(2)} MB` : '';
    const hash = info.artifactSha256 ? `，sha256 ${String(info.artifactSha256).slice(0, 12)}…` : '';
    lines.push(`产物：${info.artifactName}${size}${hash}`);
  }
  return clipBytes(lines.join('\n'), 4096);
}

async function sendPayload(w, payload, opts = {}) {
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const res = await requestJson(sendUrl(w), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    fetchImpl: opts.fetchImpl,
    timeoutMs: opts.timeoutMs || 20000,
  });
  const j = res.json || {};
  if (Number(j.errcode) === 0) return { ok: true, errcode: 0 };
  const errcode = Number(j.errcode);
  const retryable = errcode === 45009 || errcode === 45033 || errcode === -1;
  if (retryable && !opts.retried) {
    await sleep(60000);
    return sendPayload(w, payload, Object.assign({}, opts, { retried: true }));
  }
  return { ok: false, errcode, error: String(j.errmsg || '企业微信发送失败') };
}

async function sendAnnouncement(w, info, opts = {}) {
  const content = buildAnnouncement(info);
  const payload = info.format === 'text'
    ? { msgtype: 'text', text: { content: clipBytes(content, 2048) } }
    : { msgtype: 'markdown_v2', markdown_v2: { content } };
  return sendPayload(w, payload, opts);
}

async function uploadFile(w, filePath, opts = {}) {
  const stat = fs.statSync(filePath);
  if (stat.size <= 0) return { ok: false, error: '文件为空' };
  if (stat.size > (opts.maxBytes || 20971520)) return { ok: false, skipped: 'too_large', bytes: stat.size };
  const res = await requestMultipart(uploadUrl(w), {}, {
    field: 'media',
    filename: path.basename(filePath),
    contentType: 'application/octet-stream',
    data: fs.readFileSync(filePath),
  }, {
    fetchImpl: opts.fetchImpl,
    timeoutMs: opts.timeoutMs || 120000,
  });
  const j = res.json || {};
  if (Number(j.errcode) !== 0 || !j.media_id) {
    return { ok: false, errcode: Number(j.errcode), error: String(j.errmsg || 'upload_media 失败') };
  }
  return { ok: true, mediaId: String(j.media_id), bytes: stat.size };
}

async function sendFile(w, mediaId, opts = {}) {
  return sendPayload(w, { msgtype: 'file', file: { media_id: String(mediaId) } }, opts);
}

// 公告 + 可选附件；附件超限时只发公告。
async function notify(opts = {}) {
  const w = parseWebhook(opts.webhook);
  const out = { channel: 'wecom', ok: false, announcement: null, file: null };
  out.announcement = await sendAnnouncement(w, opts.info || {}, opts);
  out.ok = !!out.announcement.ok;
  if (!out.announcement.ok) return out;
  if (opts.file) {
    const up = await uploadFile(w, opts.file, opts);
    if (up.ok) {
      const sent = await sendFile(w, up.mediaId, opts);
      out.file = { ok: sent.ok, bytes: up.bytes, error: sent.error || null };
    } else {
      out.file = { ok: false, skipped: up.skipped || null, error: up.error || null, bytes: up.bytes || null };
    }
  }
  return out;
}

module.exports = {
  parseWebhook,
  buildAnnouncement,
  sendAnnouncement,
  uploadFile,
  sendFile,
  notify,
  clipBytes,
};
