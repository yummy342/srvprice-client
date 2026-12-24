'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const siteguide = require('../lib/siteguide');

// 临时建小站公开接口，断言客户端只读解析、照实标注
function serve(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => {
      resolve({ srv, baseUrl: 'http://127.0.0.1:' + srv.address().port });
    });
  });
}

function mockJxz() {
  const json = (res, obj) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(obj)); };
  return (req, res) => {
    const u = req.url;
    if (u === '/jxz/api/meta') return json(res, { product: '建小站', data_dates: { templates: '2026-12-14' } });
    if (u === '/jxz/api/intent/options') return json(res, {
      subjects: [
        { code: 'mainland', label: '大陆主体', aliases: ['大陆', '中国大陆'] },
        { code: 'hk', label: '香港主体', aliases: ['香港'] },
        { code: 'unsure', label: '主体还没定', aliases: ['不确定', '还没定'] },
      ],
      goals: [
        { code: 'store', aliases: ['独立站', '卖货'] },
        { code: 'cn', aliases: ['中文站', '国内站'] },
      ],
      subject_types: [{ code: 'person', aliases: ['个人'] }, { code: 'company', aliases: ['企业'] }],
    });
    if (u === '/jxz/api/catalog/pipeline') return json(res, {
      version: 'pipe-v1',
      steps: [{ index: 0, key: 'subject_screening', title: '定任务 · 主体分流', actor: 'web', needs_evidence: false, rollback_point: false }],
    });
    if (u.startsWith('/jxz/api/recommendations?subject=unsure')) return json(res, {
      branch: 'decide_subject_first', subject: 'unsure', goal: 'store', target_country: '',
      message: '独立站先定主体，才能推荐模板和收款。', payments: [], recommended: [], fallback: [],
    });
    if (u.startsWith('/jxz/api/recommendations?subject=hk&goal=store')) return json(res, {
      branch: 'ok', subject: 'hk', goal: 'store', target_country: 'US',
      payments: [{ id: 'stripe', name: 'Stripe', desc: '香港在官方支持列表内', subject: 'hk' }],
      recommended: [],
      fallback: [{ id: 'astra', name: 'Astra 免费版', cat_label: '海外独立站', deploy: 'PHP + MySQL', limits: '演示图须全部换掉', tested: false, recommendable: false, price: { free_or_paid: 'free', amount: 0, currency: 'CNY' } }],
      fallback_note: '暂无已实测模板可进默认推荐，下面是未实测候选，只作参考。',
      recommendable_count: 0,
    });
    if (u.startsWith('/jxz/api/recommendations?subject=mainland&goal=cn')) return json(res, {
      branch: 'ok', subject: 'mainland', goal: 'cn', target_country: '',
      payments: [{ id: 'paypal_cn', name: 'PayPal 中国', desc: '企业审核后接入', requires_business: true, subject: 'mainland' }],
      recommended: [], fallback: [], fallback_note: '', recommendable_count: 0,
    });
    if (u.startsWith('/jxz/api/catalog/compliance-pages')) return json(res, {
      data_date: '2026-12-14', disclaimer: '不是法律意见',
      pages: [{ key: 'privacy', label: '隐私政策页', required_fields: ['收集哪些信息'], note: '' }],
      content_items: [{ key: 'img', label: '商品图权利来源', gate: '上线前必须确认' }],
    });
    if (u === '/jxz/api/catalog/specials') return json(res, {
      data_date: '2026-11-07', checked_range: '2026-11-01 ~ 2026-11-07',
      items: [{ vendor: '阿里云', name: 'ECS 经济型 e', cfg: '2 核 2G', price: '¥99/年', renew: '续费 ¥712 起', verified: true }],
    });
    if (u === '/jxz/api/catalog/infra') return json(res, {
      permanent_free: [{ id: 'cloudflare', name: 'Cloudflare', note: 'DNS / CDN 免费档' }],
    });
    res.statusCode = 404; res.end('not found');
  };
}

test('建站方案：中文主体/用途归一化 → 收款渠道/模板（未实测如实标注）/检查清单/流程', async (t) => {
  const { srv, baseUrl } = await serve(mockJxz());
  t.after(() => srv.close());
  const r = await siteguide.guide({ subject: '香港', goal: '独立站', country: 'US', baseUrl, timeoutMs: 5000 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.intent.subject, 'hk');
  assert.strictEqual(r.intent.goal, 'store');
  assert.strictEqual(r.intent.branch, 'ok');
  assert.strictEqual(r.payments[0].name, 'Stripe');
  assert.strictEqual(r.template.recommended.length, 0, '未实测不进默认推荐');
  assert.strictEqual(r.template.fallback[0].tested, false);
  assert.ok(r.checklist.content_items.some((c) => c.key === 'img'));
  assert.strictEqual(r.pipeline.version, 'pipe-v1');
  assert.strictEqual(r.cost.specials[0].price, '¥99/年');
  assert.strictEqual(r.as_of.templates, '2026-12-14');
  assert.ok(r.text.includes('[未实测]'), r.text);
  assert.ok(r.text.includes('香港主体'));
  assert.ok(r.text.includes('Stripe'));
});

test('建站方案：大陆+中文站有收款且企业 required；主体未定走 decide_subject_first', async (t) => {
  const { srv, baseUrl } = await serve(mockJxz());
  t.after(() => srv.close());
  const a = await siteguide.guide({ subject: 'mainland', goal: 'cn', baseUrl, timeoutMs: 5000 });
  assert.strictEqual(a.payments[0].requires_business, true);
  const b = await siteguide.guide({ subject: '不确定', goal: 'store', baseUrl, timeoutMs: 5000 });
  assert.strictEqual(b.intent.branch, 'decide_subject_first');
  assert.ok(b.text.includes('必须先定主体'));
  assert.ok(!b.text.includes('模板建议'), '先定主体时不给模板');
});

test('建站方案：缺项不硬猜，返回 missing + 可选项', async (t) => {
  const { srv, baseUrl } = await serve(mockJxz());
  t.after(() => srv.close());
  const r = await siteguide.guide({ subject: '香港', baseUrl, timeoutMs: 5000 });
  assert.deepStrictEqual(r.missing, ['goal']);
  assert.strictEqual(r.intent.subject, 'hk');
  assert.ok(r.options.goals.length > 0);
  assert.ok(r.text.includes('先回答这几项'));
  const bad = await siteguide.guide({ subject: '火星', goal: 'store', baseUrl, timeoutMs: 5000 });
  assert.deepStrictEqual(bad.missing, ['subject']);
  assert.deepStrictEqual(bad.invalid, ['subject=火星']);
});

test('建站方案：接口不通明确报错（不猜数据）', async (t) => {
  const { srv, baseUrl } = await serve((req, res) => { res.statusCode = 503; res.end('down'); });
  t.after(() => srv.close());
  await assert.rejects(() => siteguide.guide({ subject: 'hk', goal: 'store', baseUrl, timeoutMs: 5000 }), /HTTP 503/);
});

test('建站方案：检查清单/特价接口取不到时明说，不当成没有门禁', async (t) => {
  const base = mockJxz();
  const { srv, baseUrl } = await serve((req, res) => {
    if (req.url.startsWith('/jxz/api/catalog/compliance-pages') || req.url === '/jxz/api/catalog/specials') {
      res.statusCode = 503; return res.end('down');
    }
    return base(req, res);
  });
  t.after(() => srv.close());
  const r = await siteguide.guide({ subject: 'hk', goal: 'store', baseUrl, timeoutMs: 5000 });
  assert.ok(r.unavailable.includes('compliance'));
  assert.ok(r.unavailable.includes('specials'));
  assert.strictEqual(r.checklist, null);
  assert.ok(r.text.includes('上线前检查清单：数据没取到'));
  assert.ok(r.text.includes('特价数据没取到'));
});

test('pickOption：别名子串命中最长优先，同长度取更靠后的，仍打平不猜', () => {
  const opts = [
    { code: 'mainland', label: '大陆主体', aliases: ['大陆', '中国大陆', '中国'] },
    { code: 'hk', label: '香港主体', aliases: ['香港'] },
  ];
  assert.strictEqual(siteguide.pickOption(opts, '香港公司主体'), 'hk');
  assert.strictEqual(siteguide.pickOption(opts, '中国大陆'), 'mainland');
  assert.strictEqual(siteguide.pickOption(opts, '中国香港'), 'hk', '同长度取更靠后的命中');
  assert.strictEqual(siteguide.pickOption(opts, 'hk'), 'hk');
  const tieOpts = [
    { code: 'a', label: 'A', aliases: ['测试'] },
    { code: 'b', label: 'B', aliases: ['测试'] },
  ];
  assert.strictEqual(siteguide.pickOption(tieOpts, '测试一下'), null, '同一别名指向两个主体时不猜');
  assert.strictEqual(siteguide.pickOption(opts, ''), null);
  assert.strictEqual(siteguide.pickOption(opts, '火星'), null);
});

test('CLI：site guide 走同一份 siteguide（SRVPRICE_SITE 指向本地 mock）', async (t) => {
  const { spawn } = require('child_process');
  const { srv, baseUrl } = await serve(mockJxz());
  t.after(() => srv.close());
  const child = spawn(process.execPath, [require('path').join(__dirname, '..', 'bin', 'srvprice-client.js'), 'site', 'guide', '--subject', '香港', '--goal', '独立站'],
    { env: Object.assign({}, process.env, { SRVPRICE_SITE: baseUrl }), stdio: ['ignore', 'pipe', 'pipe'] });
  const r = await new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    setTimeout(() => { try { child.kill(); } catch (_) {} resolve({ code: -1, stdout, stderr }); }, 15000);
  });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.match(r.stdout, /香港主体/);
  assert.match(r.stdout, /Stripe/);
  assert.match(r.stdout, /\[未实测\]/);
});
