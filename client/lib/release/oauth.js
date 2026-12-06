'use strict';

// GitHub OAuth Device Flow（公有客户端，不需要 client_secret）。
// start -> 用户在浏览器输入 user_code -> poll -> access_token。

const { requestForm } = require('./http');

const GITHUB = 'https://github.com';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

async function startDeviceFlow(opts = {}) {
  const clientId = String(opts.clientId || '');
  if (!clientId) throw new Error('缺少 GitHub OAuth App client_id');
  const scopes = String(opts.scopes || 'repo');
  const res = await requestForm(GITHUB + '/login/device/code', {
    client_id: clientId,
    scope: scopes,
  }, {
    fetchImpl: opts.fetchImpl,
    headers: { accept: 'application/json' },
  });
  const j = res.json || {};
  if (!j.device_code || !j.user_code || !j.verification_uri) {
    throw new Error('Device Flow 启动失败：' + JSON.stringify(j).slice(0, 300));
  }
  return {
    deviceCode: String(j.device_code),
    userCode: String(j.user_code),
    verificationUri: String(j.verification_uri),
    expiresIn: Number(j.expires_in) || 900,
    interval: Number(j.interval) || 5,
  };
}

async function pollForToken(opts = {}) {
  const clientId = String(opts.clientId || '');
  const deviceCode = String(opts.deviceCode || '');
  if (!clientId || !deviceCode) throw new Error('pollForToken 缺少 clientId/deviceCode');
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now || (() => Date.now());
  const deadline = now() + (Number(opts.expiresIn) || 900) * 1000;
  let waitMs = Math.max(1000, (Number(opts.interval) || 5) * 1000);

  while (now() < deadline) {
    await sleep(waitMs);
    const res = await requestForm(GITHUB + '/login/oauth/access_token', {
      client_id: clientId,
      device_code: deviceCode,
      grant_type: DEVICE_GRANT,
    }, {
      fetchImpl: opts.fetchImpl,
      allowHttpError: true,
      headers: { accept: 'application/json' },
    });
    const j = res.json || {};
    if (j.access_token) {
      return {
        ok: true,
        token: String(j.access_token),
        tokenType: String(j.token_type || 'bearer'),
        scope: String(j.scope || ''),
        refreshToken: j.refresh_token ? String(j.refresh_token) : '',
        expiresIn: Number(j.expires_in) || 0,
        refreshExpiresIn: Number(j.refresh_token_expires_in) || 0,
      };
    }
    if (j.error === 'authorization_pending') continue;
    if (j.error === 'slow_down') { waitMs += 5000; continue; }
    if (j.error === 'expired_token') return { ok: false, error: '设备码已过期，请重新 release login' };
    if (j.error === 'access_denied') return { ok: false, error: '用户拒绝了 GitHub 授权' };
    if (j.error) {
      return { ok: false, error: `${j.error}: ${j.error_description || ''}`.trim() };
    }
    return { ok: false, error: 'GitHub 返回了未知响应（HTTP ' + res.status + '）' };
  }
  return { ok: false, error: '等待 GitHub 授权超时' };
}

async function refreshAccessToken(opts = {}) {
  const clientId = String(opts.clientId || '');
  const refreshToken = String(opts.refreshToken || '');
  if (!clientId || !refreshToken) return { ok: false, error: '缺少 client_id/refresh_token' };
  const res = await requestForm(GITHUB + '/login/oauth/access_token', {
    client_id: clientId,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  }, {
    fetchImpl: opts.fetchImpl,
    allowHttpError: true,
    headers: { accept: 'application/json' },
  });
  const j = res.json || {};
  if (!j.access_token) return { ok: false, error: j.error || `HTTP ${res.status}` };
  return {
    ok: true,
    token: String(j.access_token),
    refreshToken: j.refresh_token ? String(j.refresh_token) : refreshToken,
    expiresIn: Number(j.expires_in) || 0,
    refreshExpiresIn: Number(j.refresh_token_expires_in) || 0,
  };
}

module.exports = { startDeviceFlow, pollForToken, refreshAccessToken };
