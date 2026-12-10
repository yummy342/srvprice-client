'use strict';

// 客户端内置配图：按设置里的生图 key 调 MXAPI 异步任务（提交→轮询→下载）。
// 默认请求 1K/16:9，避免超过发布腿单图 2MB 的内联上限。

const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');

const marketingConfig = require('./marketing_config');

function requestJson(method, urlStr, key, body, timeoutMs = 60000) {
  const url = new URL(urlStr);
  const mod = url.protocol === 'https:' ? https : http;
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve) => {
    const req = mod.request({
      protocol: url.protocol, hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname + url.search, method,
      headers: Object.assign({
        Authorization: 'Bearer ' + key,
        Accept: 'application/json',
      }, payload ? {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      } : {}),
      timeout: timeoutMs,
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = data ? JSON.parse(data) : null; } catch (_) { parsed = null; }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          resolve({ ok: false, error: `HTTP ${res.statusCode}: ${String(data).slice(0, 200)}` });
          return;
        }
        resolve({ ok: true, data: parsed });
      });
    });
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: '请求超时' }); });
    if (payload) req.write(payload);
    req.end();
  });
}

function download(urlStr, outPath, redirects = 3) {
  return new Promise((resolve) => {
    let url;
    try { url = new URL(urlStr); } catch (_) { return resolve({ ok: false, error: '图片地址不合法' }); }
    if (url.protocol !== 'https:') return resolve({ ok: false, error: '只接受 https 图片地址' });
    https.get(url, { timeout: 60000 }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume();
        resolve(download(new URL(res.headers.location, url).toString(), outPath, redirects - 1));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        resolve({ ok: false, error: `图片 HTTP ${res.statusCode}` });
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.writeFileSync(outPath, Buffer.concat(chunks));
          resolve({ ok: true, bytes: fs.statSync(outPath).size });
        } catch (e) { resolve({ ok: false, error: e.message }); }
      });
    }).on('error', (e) => resolve({ ok: false, error: e.message }))
      .on('timeout', function onT() { this.destroy(); resolve({ ok: false, error: '下载超时' }); });
  });
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function generate({ prompt, outPath, size, aspect } = {}) {
  const cfg = marketingConfig.image();
  if (!cfg.key) {
    return { ok: false, no_key: true, error: '生图 key 未配置（srvprice-client marketing setup）' };
  }
  const text = String(prompt || '').trim();
  if (!text) return { ok: false, error: '空提示词' };
  const base = cfg.api_base.replace(/\/+$/, '');
  const sub = await requestJson('POST', base + cfg.submit_path, cfg.key, {
    prompt: text,
    aspect_ratio: aspect || cfg.aspect,
    image_size: size || cfg.size,
    stream: false,
  });
  if (!sub.ok) return { ok: false, error: `生图提交失败：${sub.error}` };
  const body = sub.data || {};
  if (body.code !== 200) {
    return { ok: false, error: `生图提交失败：code=${body.code} ${String(body.message || '').slice(0, 160)}` };
  }
  const taskId = (body.data || {}).task_id;
  if (!taskId) return { ok: false, error: '生图没有返回 task_id' };

  const taskUrl = new URL(base + cfg.task_path);
  taskUrl.searchParams.set('task_id', taskId);
  const deadline = Date.now() + 300000;
  let last = '';
  while (Date.now() < deadline) {
    const r = await requestJson('GET', taskUrl.toString(), cfg.key);
    if (r.ok && r.data && r.data.code === 200) {
      const d = r.data.data || {};
      last = String(d.status || '');
      if (d.status === 'completed') {
        const result = d.result || {};
        const urls = [].concat(result.source_images || [], result.images || []).filter(Boolean);
        if (!urls.length) return { ok: false, error: '任务完成但没有图片地址' };
        const out = await download(String(urls[0]), outPath);
        if (!out.ok) return { ok: false, error: `图片下载失败：${out.error}` };
        return { ok: true, path: outPath, bytes: out.bytes,
                 meta: { provider: 'mxapi', model: cfg.model, task_id: taskId } };
      }
      if (d.status === 'failed' || d.status === 'error') {
        return { ok: false, error: `任务失败：${String((d.error || d)).slice(0, 200)}` };
      }
    }
    await sleep(5000);
  }
  return { ok: false, error: `任务轮询超时（最后状态 ${last || 'unknown'}）` };
}

module.exports = { generate, download };
