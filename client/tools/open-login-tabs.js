'use strict';
// 打开所有发布平台登录/创作者页面（一平台一标签），供人工登录；不打印任何密钥。
const http = require('http');
const fs = require('fs');
const cfg = require('../lib/config');

const urls = JSON.parse(fs.readFileSync('C:/project/_work/platform-login-urls.json', 'utf8'));
const order = ['wechat_draft','weibo','zhihu','juejin','baijiahao','cnblogs','douyin','xiaohongshu','toutiao','51cto','jianshu','segmentfault','oschina','bilibili','netease','tencentcloud','aliyun'];

function exec(step, timeoutMs = 45000) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ step });
    const req = http.request({
      host: '127.0.0.1', port: cfg.defaultPort(), path: '/exec', method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-srvprice-token': cfg.readToken(),
        'content-length': Buffer.byteLength(body),
      },
      timeout: timeoutMs,
    }, (res) => {
      let b = ''; res.on('data', d => b += d);
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (_) { resolve({ ok: false, error: b.slice(0,200) }); } });
    });
    req.on('error', e => resolve({ ok: false, error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.write(body); req.end();
  });
}

(async () => {
  const results = [];
  for (const p of order) {
    const u = (urls[p] && urls[p].login_url) || (urls[p] && urls[p].home_url);
    if (!u) { results.push({ platform: p, ok: false, error: 'no url' }); continue; }
    const r = await exec({ step_id: 'open-login-' + p, do: { action: 'open', url: u, new_tab: true }, verify: { text: '' }, fail_when: {} });
    results.push({ platform: p, url: u, ok: !!(r && r.ok), detail: (r && (r.detail || r.error)) || '' });
    await new Promise(r2 => setTimeout(r2, 350));
  }
  console.log(JSON.stringify(results, null, 1));
})();
