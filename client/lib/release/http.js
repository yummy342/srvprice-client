'use strict';

// 软件发布线的统一 HTTP：JSON / 表单 / multipart / 文件流。
// 要点：超时、有限重试（408/429/5xx）、Retry-After、错误分类、URL 脱敏。
// 传输层可注入（fetchImpl），单元测试不需要真实网络。

const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const { URL } = require('url');

const SECRET_QUERY_KEYS = new Set(['key', 'token', 'access_token', 'code', 'refresh_token', 'client_secret', 'apikey']);

class ReleaseHttpError extends Error {
  constructor(message, opts = {}) {
    super(message);
    this.name = 'ReleaseHttpError';
    this.status = Number(opts.status || 0);
    this.retryable = !!opts.retryable;
    this.body = opts.body || '';
    this.headers = opts.headers || {};
    this.rateLimit = opts.rateLimit || null;
  }
}

function defaultSleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function redactUrl(input) {
  try {
    const u = new URL(String(input));
    for (const k of [...u.searchParams.keys()]) {
      if (SECRET_QUERY_KEYS.has(k.toLowerCase())) u.searchParams.set(k, '[redacted]');
    }
    return u.toString();
  } catch (_) {
    return String(input || '').replace(/([?&](?:key|token|access_token|code|client_secret)=)[^&]*/gi, '$1[redacted]');
  }
}

function headersObject(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof headers.forEach === 'function' && !Array.isArray(headers)) {
    headers.forEach((v, k) => { out[String(k).toLowerCase()] = v; });
    return out;
  }
  for (const [k, v] of Object.entries(headers)) out[String(k).toLowerCase()] = v;
  return out;
}

function retryableStatus(status) {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function retryAfterMs(headers) {
  const h = headersObject(headers);
  const v = h['retry-after'];
  if (!v) return null;
  const sec = Number(v);
  if (Number.isFinite(sec)) return Math.max(0, sec * 1000);
  const t = Date.parse(v);
  if (Number.isFinite(t)) return Math.max(0, t - Date.now());
  return null;
}

function rateLimitOf(headers) {
  const h = headersObject(headers);
  const remaining = Number(h['x-ratelimit-remaining']);
  const reset = Number(h['x-ratelimit-reset']);
  if (!Number.isFinite(remaining)) return null;
  return { remaining, reset: Number.isFinite(reset) ? reset : null };
}

function backoffMs(attempt, baseMs = 500) {
  const exp = Math.min(8000, baseMs * Math.pow(2, Math.max(0, attempt - 1)));
  return exp + Math.floor(Math.random() * 250);
}

async function requestJson(url, opts = {}) {
  const {
    method = 'GET',
    headers = {},
    body,
    timeoutMs = 30000,
    maxAttempts = 3,
    fetchImpl = globalThis.fetch,
    sleep = defaultSleep,
  } = opts;
  if (typeof fetchImpl !== 'function') throw new ReleaseHttpError('fetch 不可用（需要 Node 18+）');

  let attempt = 0;
  for (;;) {
    attempt++;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, { method, headers, body, signal: ctrl.signal });
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
      const result = {
        status: res.status,
        ok: res.ok,
        headers: headersObject(res.headers),
        text,
        json,
        rateLimit: rateLimitOf(res.headers),
      };
      if (!res.ok) {
        const retryable = retryableStatus(res.status);
        if (retryable && attempt < maxAttempts) {
          await sleep(retryAfterMs(res.headers) ?? backoffMs(attempt));
          continue;
        }
        if (opts.allowHttpError) return result;
        throw new ReleaseHttpError(`HTTP ${res.status} ${redactUrl(url)}`, {
          status: res.status,
          retryable,
          body: String(text || '').slice(0, 600),
          headers: result.headers,
          rateLimit: result.rateLimit,
        });
      }
      return result;
    } catch (e) {
      if (e instanceof ReleaseHttpError) throw e;
      if (attempt < maxAttempts) {
        await sleep(backoffMs(attempt));
        continue;
      }
      throw new ReleaseHttpError('网络请求失败：' + (e && e.message ? e.message : String(e)), { retryable: true });
    } finally {
      clearTimeout(timer);
    }
  }
}

async function requestForm(url, fields, opts = {}) {
  const body = new URLSearchParams(fields || {}).toString();
  return requestJson(url, Object.assign({}, opts, {
    method: opts.method || 'POST',
    headers: Object.assign({
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      'user-agent': 'srvprice-client-release',
    }, opts.headers || {}),
    body,
  }));
}

function multipartBody(fields, file, boundary) {
  const chunks = [];
  for (const [k, v] of Object.entries(fields || {})) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  if (file) {
    const filename = String(file.filename || 'file.bin').replace(/["\r\n]/g, '_');
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.field || 'media'}"; filename="${filename}"\r\n` +
      `Content-Type: ${file.contentType || 'application/octet-stream'}\r\n\r\n`
    ));
    chunks.push(Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data || ''));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return Buffer.concat(chunks);
}

async function requestMultipart(url, fields, file, opts = {}) {
  const boundary = opts.boundary || ('----srvprice' + crypto.randomBytes(10).toString('hex'));
  const body = multipartBody(fields, file, boundary);
  return requestJson(url, Object.assign({}, opts, {
    method: opts.method || 'POST',
    headers: Object.assign({
      'content-type': 'multipart/form-data; boundary=' + boundary,
      'content-length': String(body.length),
      accept: 'application/json',
      'user-agent': 'srvprice-client-release',
    }, opts.headers || {}),
    body,
  }));
}

// 文件流上传（GitHub Release 资产）：避免把大文件整个读进内存，可重试。
function requestFileStream(url, filePath, opts = {}) {
  const {
    method = 'POST',
    headers = {},
    contentType = 'application/octet-stream',
    timeoutMs = 300000,
    maxAttempts = 3,
    sleep = defaultSleep,
  } = opts;
  const stat = fs.statSync(filePath);
  let attempt = 0;
  return new Promise((resolve, reject) => {
    const go = () => {
      attempt++;
      const u = new URL(url);
      const req = https.request({
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method,
        headers: Object.assign({
          'content-type': contentType,
          'content-length': String(stat.size),
          accept: 'application/vnd.github+json',
          'user-agent': 'srvprice-client-release',
        }, headers),
        timeout: timeoutMs,
      }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { text += c; });
        res.on('end', () => {
          let json = null;
          try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
          const result = { status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, headers: headersObject(res.headers), text, json };
          if (!result.ok) {
            const retryable = retryableStatus(res.statusCode);
            if (retryable && attempt < maxAttempts) {
              setTimeout(go, retryAfterMs(res.headers) ?? backoffMs(attempt));
              return;
            }
            reject(new ReleaseHttpError(`HTTP ${res.statusCode} 上传失败`, {
              status: res.statusCode, retryable, body: text.slice(0, 600), headers: result.headers,
            }));
            return;
          }
          resolve(result);
        });
      });
      req.on('error', (e) => {
        if (attempt < maxAttempts) { setTimeout(go, backoffMs(attempt)); return; }
        reject(new ReleaseHttpError('上传失败：' + e.message, { retryable: true }));
      });
      req.on('timeout', () => { req.destroy(new Error('timeout')); });
      const stream = fs.createReadStream(filePath);
      stream.on('error', (e) => { try { req.destroy(); } catch (_) {} reject(new ReleaseHttpError('读取文件失败：' + e.message)); });
      stream.pipe(req);
    };
    go();
  });
}

const CONTENT_TYPES = {
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tgz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.json': 'application/json',
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.sha256': 'text/plain',
  '.js': 'application/javascript',
  '.exe': 'application/vnd.microsoft.portable-executable',
  '.msi': 'application/x-msi',
  '.dmg': 'application/x-apple-diskimage',
  '.pkg': 'application/x-newton-compatible-pkg',
  '.deb': 'application/vnd.debian.binary-package',
  '.rpm': 'application/x-rpm',
  '.sig': 'application/pgp-signature',
  '.asc': 'application/pgp-signature',
};

function inferContentType(filename) {
  const name = String(filename || '').toLowerCase();
  const i = name.lastIndexOf('.');
  return (i >= 0 && CONTENT_TYPES[name.slice(i)]) || 'application/octet-stream';
}

module.exports = {
  ReleaseHttpError,
  requestJson,
  requestForm,
  requestMultipart,
  requestFileStream,
  inferContentType,
  redactUrl,
  defaultSleep,
  retryableStatus,
};
