'use strict';

// GitHub REST：Release、资产上传、Actions workflow 触发/轮询。
// 资产上传走流式（不整文件读内存），Content-Type 按扩展名推断。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { requestJson, requestFileStream, inferContentType, ReleaseHttpError } = require('./http');

const API = 'https://api.github.com';

function createClient(opts = {}) {
  const token = String(opts.token || '');
  const fetchImpl = opts.fetchImpl;
  const userAgent = opts.userAgent || 'srvprice-client-release';
  const baseHeaders = {
    authorization: 'Bearer ' + token,
    accept: 'application/vnd.github+json',
    'user-agent': userAgent,
    'x-github-api-version': '2022-11-28',
  };
  const api = (method, pathname, body, o = {}) => requestJson(API + pathname, {
    method,
    headers: Object.assign({}, baseHeaders, body ? { 'content-type': 'application/json' } : {}),
    body: body ? JSON.stringify(body) : undefined,
    fetchImpl,
    timeoutMs: o.timeoutMs || 30000,
    maxAttempts: o.maxAttempts || 3,
    allowHttpError: !!o.allowHttpError,
  });

  return {
    token,
    api,
    whoami: () => api('GET', '/user'),
    getRepo: (repo) => api('GET', `/repos/${repo}`, null, { allowHttpError: true }),
    rateLimit: () => api('GET', '/rate_limit'),
    getReleaseByTag: async (repo, tag) => {
      const r = await api('GET', `/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, null, { allowHttpError: true });
      return r.status === 404 ? null : (r.json || null);
    },
    listAssets: async (repo, releaseId) => {
      const r = await api('GET', `/repos/${repo}/releases/${releaseId}/assets?per_page=100`);
      return Array.isArray(r.json) ? r.json : [];
    },
    createRelease: (repo, data) => api('POST', `/repos/${repo}/releases`, data),
    deleteAsset: (repo, assetId) => api('DELETE', `/repos/${repo}/releases/assets/${assetId}`),
    uploadAsset: (uploadUrl, filePath, o = {}) => requestFileStream(
      stripUploadUrl(uploadUrl) + '?name=' + encodeURIComponent(path.basename(filePath)),
      filePath,
      {
        headers: { authorization: 'Bearer ' + token, 'user-agent': userAgent },
        contentType: inferContentType(filePath),
        fetchImpl,
        timeoutMs: o.timeoutMs || 600000,
        maxAttempts: o.maxAttempts || 3,
      }
    ),
    getWorkflow: async (repo, filename) => {
      const r = await api('GET', `/repos/${repo}/actions/workflows/${encodeURIComponent(filename)}`, null, { allowHttpError: true });
      return r.status === 404 ? null : (r.json || null);
    },
    dispatchWorkflow: (repo, workflowId, ref, inputs) =>
      api('POST', `/repos/${repo}/actions/workflows/${workflowId}/dispatches`, { ref, inputs }),
    listWorkflowRuns: async (repo, workflowId, o = {}) => {
      const r = await api('GET', `/repos/${repo}/actions/workflows/${workflowId}/runs?event=workflow_dispatch&per_page=${Number(o.perPage) || 20}`);
      return (r.json && r.json.workflow_runs) || [];
    },
    getRun: (repo, runId) => api('GET', `/repos/${repo}/actions/runs/${runId}`),
    getRunJobs: async (repo, runId) => {
      const r = await api('GET', `/repos/${repo}/actions/runs/${runId}/jobs?per_page=50`);
      return (r.json && r.json.jobs) || [];
    },
  };
}

function stripUploadUrl(u) {
  return String(u || '').replace(/\{.*\}$/, '');
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', (d) => h.update(d));
    s.on('error', reject);
    s.on('end', () => resolve(h.digest('hex')));
  });
}

async function ensureRelease(client, repo, data) {
  const existing = await client.getReleaseByTag(repo, data.tag_name);
  if (existing) return { release: existing, created: false };
  try {
    const r = await client.createRelease(repo, data);
    return { release: r.json, created: true };
  } catch (e) {
    if (e instanceof ReleaseHttpError && (e.status === 422 || e.status === 409)) {
      const again = await client.getReleaseByTag(repo, data.tag_name);
      if (again) return { release: again, created: false };
    }
    throw e;
  }
}

async function uploadAssets(opts) {
  const { client, repo, release, files, maxAssetBytes, replace } = opts;
  const results = [];
  const existing = await client.listAssets(repo, release.id);
  const byName = new Map((existing || []).map((a) => [a.name, a]));
  let assetCount = existing.length;

  for (const file of files || []) {
    const name = path.basename(file);
    if (!fs.existsSync(file)) {
      results.push({ file: name, ok: false, error: '文件不存在' });
      continue;
    }
    const stat = fs.statSync(file);
    if (stat.size > maxAssetBytes) {
      results.push({ file: name, ok: false, error: `超过单资产上限（${maxAssetBytes} 字节）` });
      continue;
    }
    const sha256 = await sha256File(file);
    const prev = byName.get(name);
    if (prev) {
      const sameSize = Number(prev.size) === stat.size;
      const prevDigest = String(prev.digest || '').replace(/^sha256:/, '');
      const sameHash = prevDigest ? prevDigest === sha256 : sameSize;
      if (sameSize && sameHash) {
        results.push({ file: name, ok: true, skipped: true, url: prev.browser_download_url || null, sha256 });
        continue;
      }
      if (!replace) {
        results.push({ file: name, ok: false, error: '同名资产已存在且内容不同（用 --replace-assets 覆盖）', url: prev.browser_download_url || null });
        continue;
      }
      await client.deleteAsset(repo, prev.id);
      byName.delete(name);
      assetCount = Math.max(0, assetCount - 1);
    }
    if (assetCount >= 1000) {
      results.push({ file: name, ok: false, error: '资产数量达到 1000 上限' });
      continue;
    }
    try {
      const up = await client.uploadAsset(release.upload_url, file);
      const j = up.json || {};
      byName.set(j.name || name, j);
      assetCount++;
      results.push({ file: name, ok: true, url: j.browser_download_url || null, bytes: stat.size, sha256 });
    } catch (e) {
      // 上传失败可能是网络中断但其实已成功：回查一次再判定。
      try {
        const after = await client.listAssets(repo, release.id);
        const hit = (after || []).find((a) => a.name === name && Number(a.size) === stat.size);
        if (hit) {
          results.push({ file: name, ok: true, recovered: true, url: hit.browser_download_url || null, sha256 });
          continue;
        }
      } catch (_) { /* 回查失败则按原错误返回 */ }
      results.push({ file: name, ok: false, error: e.message });
    }
  }
  return results;
}

function findRunByName(runs, marker) {
  const needle = String(marker || '');
  return (runs || []).find((r) =>
    String(r.run_name || '').includes(needle) || String(r.display_title || '').includes(needle)
  ) || null;
}

module.exports = {
  createClient,
  ensureRelease,
  uploadAssets,
  sha256File,
  stripUploadUrl,
  findRunByName,
};
