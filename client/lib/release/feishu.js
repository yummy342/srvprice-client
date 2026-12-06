'use strict';

// 飞书自建应用机器人：tenant_access_token → 上传文件 → 发卡片/文件。
// 自定义机器人发文件不可靠，所以走应用机器人（app_id/app_secret + bot 入群）。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { requestJson, requestMultipart } = require('./http');

const BASE = 'https://open.feishu.cn';
const tokenCache = new Map();

function clearTokenCache() {
  tokenCache.clear();
}

function createClient(opts = {}) {
  const appId = String(opts.appId || '');
  const appSecret = String(opts.appSecret || '');
  const fetchImpl = opts.fetchImpl;
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now || (() => Date.now());
  if (!appId || !appSecret) throw new Error('缺少飞书 app_id / app_secret');

  async function getToken(force = false) {
    const hit = tokenCache.get(appId);
    if (!force && hit && hit.expiresAt > now() + 60000) return hit.token;
    const res = await requestJson(BASE + '/open-apis/auth/v3/tenant_access_token/internal', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      fetchImpl,
      allowHttpError: true,
    });
    const j = res.json || {};
    if (Number(j.code) !== 0 || !j.tenant_access_token) {
      throw new Error(`飞书 tenant_access_token 失败：${j.code || res.status} ${j.msg || ''}`.trim());
    }
    const ttlSec = Number(j.expire) || 7200;
    tokenCache.set(appId, { token: String(j.tenant_access_token), expiresAt: now() + (ttlSec - 300) * 1000 });
    return String(j.tenant_access_token);
  }

  async function api(method, pathname, body, o = {}) {
    const token = await getToken(false);
    const res = await requestJson(BASE + pathname, {
      method,
      headers: Object.assign({ authorization: 'Bearer ' + token }, body ? { 'content-type': 'application/json' } : {}),
      body: body ? JSON.stringify(body) : undefined,
      fetchImpl,
      allowHttpError: true,
      timeoutMs: o.timeoutMs || 30000,
    });
    const j = res.json || {};
    const code = Number(j.code);
    if (code === 0) return { ok: true, data: j.data || j, raw: j };
    // token 失效：清缓存重试一次
    if ((code === 99991663 || code === 99991664) && !o.retriedToken) {
      tokenCache.delete(appId);
      return api(method, pathname, body, Object.assign({}, o, { retriedToken: true }));
    }
    // 频率限制：等 1 秒重试一次
    if (code === 99991400 && !o.retriedFreq) {
      await sleep(1000);
      return api(method, pathname, body, Object.assign({}, o, { retriedFreq: true }));
    }
    return { ok: false, code, msg: String(j.msg || ''), status: res.status };
  }

  return {
    appId,
    getToken,
    listChats: async (name) => {
      const r = await api('GET', '/open-apis/im/v1/chats?page_size=100');
      if (!r.ok) return r;
      const items = (r.data && r.data.items) || [];
      const filter = String(name || '').toLowerCase();
      const chats = items
        .map((c) => ({ chat_id: c.chat_id, name: c.name || '', description: c.description || '' }))
        .filter((c) => !filter || c.name.toLowerCase().includes(filter) || c.chat_id === name);
      return { ok: true, chats };
    },
    uploadFile: async (filePath, o = {}) => {
      const stat = fs.statSync(filePath);
      if (stat.size <= 0) return { ok: false, code: 234010, msg: '文件为空' };
      const max = Number(o.maxBytes) || 31457280;
      if (stat.size > max) return { ok: false, skipped: 'too_large', bytes: stat.size };
      const token = await getToken(false);
      // 这里用 requestMultipart 直接带 Authorization（token 已经拿到）
      const up = await requestMultipart(BASE + '/open-apis/im/v1/files', {
        file_type: 'stream',
        file_name: path.basename(filePath),
      }, {
        field: 'file',
        filename: path.basename(filePath),
        contentType: 'application/octet-stream',
        data: fs.readFileSync(filePath),
      }, {
        fetchImpl,
        headers: { authorization: 'Bearer ' + token },
        timeoutMs: 120000,
      });
      const j = up.json || {};
      if (Number(j.code) !== 0 || !j.data || !j.data.file_key) {
        return { ok: false, code: Number(j.code), msg: String(j.msg || '上传文件失败'), status: up.status };
      }
      return { ok: true, fileKey: String(j.data.file_key), bytes: stat.size };
    },
    sendCard: async (chatId, card, uuid) => api('POST', '/open-apis/im/v1/messages?receive_id_type=chat_id', {
      receive_id: chatId,
      msg_type: 'interactive',
      content: JSON.stringify(card),
      uuid: String(uuid || '').slice(0, 50),
    }),
    sendFile: async (chatId, fileKey, uuid) => api('POST', '/open-apis/im/v1/messages?receive_id_type=chat_id', {
      receive_id: chatId,
      msg_type: 'file',
      content: JSON.stringify({ file_key: fileKey }),
      uuid: String(uuid || '').slice(0, 50),
    }),
  };
}

function buildCard(info) {
  const title = [info.title, info.version].filter(Boolean).join(' ');
  const md = [];
  for (const l of info.lines || []) if (l) md.push(String(l));
  const links = [];
  if (info.releaseUrl) links.push(`[GitHub Release](${info.releaseUrl})`);
  if (info.npmUrl) links.push(`[npm](${info.npmUrl})`);
  if (links.length) md.push(links.join('  ·  '));
  if (info.artifactName) {
    const size = info.artifactBytes ? ` · ${(info.artifactBytes / 1048576).toFixed(2)} MB` : '';
    const hash = info.artifactSha256 ? ` · sha256 ${String(info.artifactSha256).slice(0, 12)}…` : '';
    md.push(`**产物**：${info.artifactName}${size}${hash}`);
  }
  return {
    schema: '2.0',
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: title || '软件发布' },
      template: info.prerelease ? 'orange' : 'blue',
    },
    body: { elements: [{ tag: 'markdown', content: md.join('\n') || title || '' }] },
  };
}

function uuidFor(seed, suffix) {
  return ('rel_' + crypto.createHash('sha256').update(String(seed) + '|' + String(suffix)).digest('hex')).slice(0, 50);
}

async function notify(opts = {}) {
  const client = createClient(opts);
  const chatId = String(opts.chatId || '');
  if (!chatId) return { ok: false, error: '缺少飞书 chat_id' };
  const out = { channel: 'feishu', ok: false, card: null, file: null };
  const cardUuid = uuidFor(opts.uuidSeed || (opts.info && opts.info.key) || chatId, 'feishu_card');
  const card = buildCard(opts.info || {});
  out.card = await client.sendCard(chatId, card, cardUuid);
  out.ok = !!out.card.ok;
  if (!out.card.ok) return out;
  if (opts.file) {
    const up = await client.uploadFile(opts.file, opts);
    if (up.ok) {
      const sent = await client.sendFile(chatId, up.fileKey, uuidFor(opts.uuidSeed || chatId, 'feishu_file'));
      out.file = { ok: sent.ok, bytes: up.bytes, error: sent.msg || null };
    } else {
      out.file = { ok: false, skipped: up.skipped || null, error: up.msg || null, bytes: up.bytes || null };
    }
  }
  return out;
}

module.exports = {
  createClient,
  buildCard,
  uuidFor,
  notify,
  clearTokenCache,
};
