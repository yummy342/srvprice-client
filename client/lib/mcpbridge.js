'use strict';

// CSDN 同步助手 MCP 的共享桥客户端。
// MCP server（csdn-article-sync-mcp）监听 127.0.0.1:3721，第一个实例是 primary，
// 暴露 POST /mcp-bridge/request（Bearer CSDN_PUBLISH_MCP_TOKEN），body {method,params}。
// 这里只走回环 HTTP，不直接连扩展 WS。
const http = require('http');
const { URL } = require('url');

class McpBridgeError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'McpBridgeError';
    this.status = status;
  }
}

function call(baseUrl, pathname, { method = 'GET', body, token, timeoutMs = 120000 } = {}) {
  const url = new URL(pathname, baseUrl);
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port || 80,
      path: url.pathname + url.search,
      method,
      headers: Object.assign({
        Authorization: 'Bearer ' + token,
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
        try { parsed = data ? JSON.parse(data) : null; } catch (_) { parsed = { raw: data.slice(0, 500) }; }
        if (res.statusCode !== 200) {
          reject(new McpBridgeError(res.statusCode,
            (parsed && (parsed.error || parsed.raw)) || ('MCP 桥 HTTP ' + res.statusCode)));
          return;
        }
        resolve(parsed || {});
      });
    });
    req.on('error', (e) => reject(new McpBridgeError(0, 'MCP 桥不可达：' + e.message)));
    req.on('timeout', () => { req.destroy(); reject(new McpBridgeError(0, 'MCP 请求超时')); });
    if (payload) req.write(payload);
    req.end();
  });
}

function createMcpBridge({ baseUrl = 'http://127.0.0.1:3721', token, timeoutMs = 120000 } = {}) {
  if (!token) throw new Error('缺少 CSDN_PUBLISH_MCP_TOKEN');
  async function request(method, params) {
    const r = await call(baseUrl, '/mcp-bridge/request', {
      method: 'POST', body: { method, params: params || {} }, token, timeoutMs,
    });
    if (r && r.error) throw new McpBridgeError(0, String(r.error));
    return r && Object.prototype.hasOwnProperty.call(r, 'result') ? r.result : r;
  }
  return {
    baseUrl,
    async status() {
      const r = await call(baseUrl, '/mcp-bridge/status', { token, timeoutMs: 8000 });
      return { instanceId: r.instanceId, connected: !!r.connected };
    },
    request,
    listPlatforms(forceRefresh = false) {
      return request('listPlatforms', { forceRefresh: !!forceRefresh });
    },
    checkAuth(platform) {
      return request('checkAuth', { platform });
    },
    syncArticle(payload) {
      return request('syncArticle', payload);
    },
    getSyncTask(idempotencyKey) {
      return request('getSyncTask', { idempotencyKey });
    },
    async uploadImage(imageData, mimeType, platform) {
      const CHUNK = 512 * 1024;
      if (imageData.length < 1024 * 1024) {
        return request('uploadImage', { imageData, mimeType, platform });
      }
      const uploadId = require('crypto').randomUUID();
      const totalChunks = Math.ceil(imageData.length / CHUNK);
      await request('uploadImage:start', { uploadId, totalChunks, mimeType, platform });
      for (let i = 0; i < totalChunks; i++) {
        await request('uploadImage:chunk', {
          uploadId, chunkIndex: i,
          data: imageData.slice(i * CHUNK, (i + 1) * CHUNK),
        });
      }
      return request('uploadImage:complete', { uploadId });
    },
  };
}

module.exports = { createMcpBridge, McpBridgeError };
