'use strict';

// 客户端内置营销写作器：不依赖本地 Python/Easel，也不要求 agent 自己调 LLM。
// key 解析顺序：环境变量 → 本机 freemodel 控制台 key（浏览器 localStorage）。
// 没有 key 时返回 needs_human，指引用户运行 srvprice-client freemodel key。

const crypto = require('crypto');
const http = require('http');
const https = require('https');

const freemodel = require('./freemodel');
const marketingConfig = require('./marketing_config');

// 默认写作模型/基址统一来自 marketing_config（内部读 model-support 的 publish/write，缺失回退常量）。
const DEFAULT_BASE = marketingConfig.LLM_DEFAULTS.base_url;
const DEFAULT_MODEL = process.env.MARKETING_LLM_MODEL || marketingConfig.LLM_DEFAULTS.model;
const TIMEOUT_MS = 180000;

const FORBIDDEN = [
  '优惠', '免费', '保证', '稳赚', '零风险', '包过', '限时', '扫码',
  '加微信', '私信', '立即下单', '点击购买',
];
const FORBIDDEN_RE = /(?:最(?:好|优|强|佳|便宜|划算|快|稳|专业|靠谱|值得|低|高|省)|唯一(?:选择|方案|途径|办法|标准)?|绝对(?:安全|保证|可靠|正确|有效)?|必(?:看|买|入|选|囤|冲|抢|胜))/;
const SAFE_REWRITES = [
  ['最佳', '合适'], ['最好', '更合适'], ['最优', '更合适'], ['最强', '更可靠'],
  ['最便宜', '价格较低'], ['最划算', '更合适'], ['最专业', '更可靠'],
  ['最靠谱', '更可靠'], ['最值得', '值得考虑'], ['最稳', '更稳定'],
  ['最快', '较快'], ['最省', '更省'],
  ['最低', '较低'], ['最高', '较高'], ['最大', '较大'], ['最小', '较小'],
  ['最多', '较多'], ['最少', '较少'], ['唯一', '少数'], ['绝对', '通常'],
  ['必买', '建议考虑'], ['优惠', '价格空间'], ['免费', '不额外收费'],
  ['保证', '尽量'], ['零风险', '风险较低'], ['稳赚', ''],
];

function qid() {
  const t = new Date();
  const stamp = t.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return `mk-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

function requestJson(base, key, body, timeoutMs = TIMEOUT_MS) {
  let url;
  try { url = new URL(String(base).replace(/\/+$/, '') + '/chat/completions'); }
  catch (_) { return Promise.resolve({ ok: false, error: 'LLM base 不合法' }); }
  const mod = url.protocol === 'https:' ? https : http;
  const payload = JSON.stringify(body);
  return new Promise((resolve) => {
    const req = mod.request({
      protocol: url.protocol, hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname, method: 'POST',
      headers: {
        Authorization: 'Bearer ' + key,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      },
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
        const text = parsed && parsed.choices && parsed.choices[0]
          && parsed.choices[0].message && parsed.choices[0].message.content;
        if (!text) { resolve({ ok: false, error: 'LLM 返回没有内容' }); return; }
        resolve({ ok: true, text: String(text), model: parsed.model || body.model });
      });
    });
    req.on('error', (e) => resolve({ ok: false, error: `LLM 不可达：${e.message}` }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'LLM 超时' }); });
    req.write(payload);
    req.end();
  });
}

async function resolveProvider() {
  // 首选本地设置（marketing setup 写入的 DPAPI secret），env 只作开发兜底。
  const saved = marketingConfig.llm();
  if (saved.key) {
    return {
      ok: true, key: saved.key, provider: 'settings',
      base: saved.base_url || DEFAULT_BASE,
      model: saved.model || DEFAULT_MODEL,
    };
  }
  const envKey = process.env.MARKETING_LLM_KEY;
  if (envKey) {
    return {
      ok: true, key: envKey, provider: 'env',
      base: process.env.MARKETING_LLM_BASE || DEFAULT_BASE,
      model: process.env.MARKETING_LLM_MODEL || DEFAULT_MODEL,
    };
  }
  try {
    const r = await freemodel.captureKey({ timeoutMs: 20000 });
    if (r && r.ok && r.key) {
      return {
        ok: true, key: r.key, provider: 'freemodel',
        base: r.base_url || DEFAULT_BASE,
        model: process.env.MARKETING_LLM_MODEL || DEFAULT_MODEL,
      };
    }
  } catch (_) { /* 落到 needs_human */ }
  return {
    ok: false, error: 'no_llm_key',
    human: {
      kind: 'login', platform: 'freemodel',
      message: '先在 alli 控制台登录（或运行 srvprice-client freemodel key），让本机拿到写作模型 key',
      url: freemodel.CONSOLE_URL,
    },
  };
}

function buildPrompt({ product, audience, platforms }) {
  return [
    `你是中文内容编辑。为「${product}」写一篇面向「${audience || '相关读者'}」的实用文章，准备发布到：${(platforms || []).join('、') || '中文内容平台'}。`,
    '',
    '只输出下面两段，不要解释，不要代码块：',
    'TITLE: 标题',
    'BODY:',
    'Markdown 正文（从下一行开始）',
    '',
    '要求：',
    '- 标题 15–30 个中文字，具体、不夸张。',
    '- 正文 1200–1800 个中文字，4–6 个二级标题（##），每个小节给可执行的做法或检查点。',
    '- 不出现品牌名、网址、联系方式、价格承诺、诱导下单。',
    '- 不使用这些词：优惠、免费、保证、稳赚、零风险、包过、限时、扫码、加微信、私信、点击购买、立即下单。',
    '- 不使用「最佳/最好/最优/最强/最便宜/最划算/最专业/最靠谱/最值得/唯一/绝对/必买」这类绝对化表达，改用「更合适/更可靠/值得考虑」等中性说法。',
    '- 正文只用 Markdown 文本，不要图片。',
  ].join('\n');
}

function parseResult(text) {
  const s = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  // 首选 TITLE/BODY 分隔格式：Markdown 正文里的换行不容易把 JSON 弄坏。
  const tm = /^\s*TITLE:\s*(.+)$/m.exec(s);
  const bm = /^\s*BODY:\s*$/m.exec(s);
  if (tm && bm) {
    const title = tm[1].trim();
    const body = s.slice(bm.index + bm[0].length).trim();
    if (title && body) return { title, body };
  }
  let obj = null;
  try { obj = JSON.parse(s); } catch (_) {
    const a = s.indexOf('{'); const b = s.lastIndexOf('}');
    if (a >= 0 && b > a) { try { obj = JSON.parse(s.slice(a, b + 1)); } catch (_) { obj = null; } }
  }
  if (!obj || typeof obj !== 'object') return null;
  const title = String(obj.title || '').trim();
  const body = String(obj.body_md || '').trim();
  if (!title || !body) return null;
  return { title, body };
}

function autoRewrite({ title, body }) {
  let t = String(title || '');
  let b = String(body || '');
  for (const [from, to] of SAFE_REWRITES) {
    t = t.split(from).join(to);
    b = b.split(from).join(to);
  }
  return { title: t.trim(), body: b.replace(/\n{3,}/g, '\n\n').trim() };
}

function lintText({ title, body }) {
  const all = title + '\n' + body;
  for (const w of FORBIDDEN) if (all.includes(w)) return `命中禁用词：${w}`;
  const m = FORBIDDEN_RE.exec(all);
  if (m) return `命中绝对化表达：${m[0]}`;
  if (title.replace(/\s/g, '').length > 32) return '标题超过 32 字';
  if (body.replace(/\s/g, '').length < 600) return '正文不足 600 字';
  return '';
}

async function generate({ product, audience, platforms }) {
  const p = await resolveProvider();
  if (!p.ok) return { ok: false, error: p.error, human: p.human };
  const prompt = buildPrompt({ product, audience, platforms });
  let last = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const ask = attempt === 0 ? prompt : prompt
      + `\n\n上一轮输出不合格（${last}）。请重写，正文至少 1200 字，并严格避开禁用词。`;
    const r = await requestJson(p.base, p.key, {
      model: p.model,
      messages: [{ role: 'user', content: ask }],
      temperature: 0.4,
      max_tokens: 4000,
    });
    if (!r.ok) return { ok: false, error: r.error };
    let parsed = parseResult(r.text);
    if (!parsed) { last = '不是合法 JSON'; continue; }
    last = lintText(parsed);
    if (last && attempt === 1) {
      const fixed = autoRewrite(parsed);
      const err2 = lintText(fixed);
      if (!err2) { parsed = fixed; last = ''; } else { last = err2; }
    }
    if (last) continue;
    const id = qid();
    // 默认标签：部分平台（知乎/腾讯云）建稿要求标签，避免每次都被打回。
    const tags = '云服务器,网站上线';
    const markdown = `---\ntitle: ${parsed.title}\nslug: srvprice\nqid: ${id}\ntags: ${tags}\n---\n\n${parsed.body}\n`;
    return {
      ok: true,
      markdown,
      manifest: {
        generator: 'client-llm',
        provider: p.provider,
        model: r.model || p.model,
        qid: id,
        title: parsed.title,
        chars: parsed.body.replace(/\s/g, '').length,
        created_at: new Date().toISOString(),
      },
    };
  }
  return { ok: false, error: `生成稿未过自检：${last}` };
}

module.exports = { generate, resolveProvider, buildPrompt, lintText, autoRewrite, FORBIDDEN, FORBIDDEN_RE };
