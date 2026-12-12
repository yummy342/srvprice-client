'use strict';

// 免费额度自动获取框架（优先批）：
// - 目录 data/free-quotas.json（mode: inspect | claim | research | unsupported | free_models）
// - 通过本地桥+扩展打开领取页；登录/实名/验证码停人工门；只点配置里的领取按钮。
// - 不注册、不实名、不付款、不保存 key；结果只记状态与页面摘要。

const fs = require('fs');
const path = require('path');
const bc = require('./bridgeclient');
const cfg = require('./config');

const CATALOG_PATH = process.env.FREEQUOTA_CATALOG || path.join(__dirname, '..', 'data', 'free-quotas.json');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function bridgeExec(step, timeoutMs = 60000) {
  return bc.execStep(step, timeoutMs, { port: require('./bridgeport')() });
}

async function closeTab(tabId, vendor) {
  if (!tabId) return;
  await bridgeExec({ step_id: 'fq-close-' + (vendor || ''), do: { action: 'close', tab_id: tabId } }, 10000);
}

function loadCatalog() {
  const data = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
  const items = Array.isArray(data.items) ? data.items : [];
  return { path: CATALOG_PATH, data, items };
}

function sanitize(text) {
  return String(text || '')
    .replace(/\b(sk-[A-Za-z0-9_-]{6,}|eyJ[A-Za-z0-9._-]{10,}|AKID[A-Za-z0-9]{6,}|AIza[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|LTAI[A-Za-z0-9]{12,}|AKLT[A-Za-z0-9]{12,})\b/g, '[redacted]')
    .replace(/([?&](?:token|access_token|api_key|apikey|key|secret|signature|sig)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/\s+/g, ' ')
    .slice(0, 800);
}

function detectStatus(text, item) {
  const t = String(text || '');
  if (/仅限个人用户|暂不支持企业用户|企业用户.*不支持/.test(t)) return 'ineligible';
  if (/领取成功|已领取|已发放|已到账|恭喜/.test(t)) return 'claimed';
  // 2026-12-03：去掉裸「暂无」（控制台有无 Token 消耗等无关文案会误判）
  if (/可领取\s*0|已领完|没有可领取/.test(t)) return 'no_rewards';
  // 2026-12-12：领取弹窗「全选（0/0）/暂无数据」= 本项目确实没有可领额度（腾讯 TokenHub 实测），
  // 不能误报成 models_not_found。只在 claim 模式且文案带免费/体验/领取语境时生效。
  if (item && item.mode === 'claim' &&
      /全选\s*[（(]\s*0\s*\/\s*0\s*[)）]|暂无可领取/.test(t) &&
      /免费|体验|领取/.test(t)) return 'no_rewards';
  if (/扫码登录|请先登录|登录后|账号登录/.test(t) && t.length < 1200) return 'needs_login';
  if (item && item.mode === 'inspect') return 'inspected';
  return 'not_found';
}

async function clickContains(text) {
  return bridgeExec({ step_id: 'fq-click-contains', do: { action: 'dom_click_contains', text } }, 30000);
}

async function listChoices() {
  return bridgeExec({ step_id: 'fq-list-choices', do: { action: 'list_choice_labels' } }, 30000);
}

async function listModelCards() {
  return bridgeExec({ step_id: 'fq-list-model-cards', do: { action: 'list_model_cards' } }, 30000);
}

// 2026-12-03：模型广场/价目表通用卡片列表（按选择器）
async function listCards(selector, opts = {}) {
  return bridgeExec({
    step_id: 'fq-list-cards',
    do: { action: 'list_cards', selector, max: Number(opts.max || 400), text_limit: Number(opts.textLimit || 400) }
  }, 45000);
}

// 分页读全量页面文本（frames_text 支持 from/limit）
async function readFullText(opts = {}) {
  const chunk = Math.max(10000, Number(opts.chunk || 60000));
  const maxChunks = Math.max(1, Number(opts.maxChunks || 20));
  const timeoutMs = Number(opts.timeoutMs || 45000);
  let full = '', from = 0, total = 0;
  for (let i = 0; i < maxChunks; i++) {
    const r = await bridgeExec({ step_id: 'fq-text-page', do: { action: 'frames_text', from, limit: chunk } }, timeoutMs);
    if (!r.ok || !Array.isArray(r.detail)) return { text: full, total, error: r.error || null };
    const main = r.detail.find((f) => /^https?:/.test(f.url || '')) || r.detail[0] || {};
    total = Number(main.total || 0);
    full += String(main.text || '');
    from += chunk;
    if (from >= total) break;
  }
  return { text: full, total };
}

const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.\-]*\/[A-Za-z0-9_.:\-]+$/;

// SiliconFlow 模型广场卡片：「… Free|限时免费 模型ID vendor 描述…」
function parseSiliconCards(cards) {
  const out = [];
  const seen = new Set();
  for (const c of cards || []) {
    const text = String(c && (c.text || c) || '');
    const toks = text.split(/\s+/);
    const id = toks.find((x) => MODEL_ID_RE.test(x));
    if (!id || seen.has(id)) continue;
    const limited = /限时免费/.test(text);
    if (!limited && !toks.includes('Free')) continue;
    seen.add(id);
    out.push({ model_id: id, limited, deprecated: /\bDeprecated\b/.test(text) });
  }
  return out;
}

// Poixe 价格表行：「model-name free $in - $out …」→ 调用 id 加 :free
function parsePoixeRows(rows) {
  const out = [];
  const seen = new Set();
  for (const r of rows || []) {
    const text = String(r && (r.text || r) || '');
    const toks = text.split(/\s+/);
    if (toks.length < 2 || toks[1] !== 'free') continue;
    const id = toks[0] + ':free';
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ model_id: id });
  }
  return out;
}

// AIHubMix 官方博客列出 -free 模型 ID（官网模型列表不标免费）
// 正文里的 “Classifier-Free / duty-free” 也会命中后缀，用“含数字或已知模型前缀”过滤
const MODEL_FREE_PREFIX = /^(gpt|o[1-9]|claude|gemini|gemma|glm|kimi|k2|qwen|llama|mistral|mixtral|deepseek|doubao|mimo|ling|step|coding|xiaomi|grok|nemotron|phi|yi|baichuan|hunyuan|ernie|nova|command|jamba|olmo|smol|hermes|wizard|vicuna|falcon|mpt|pythia|dbrx|arctic|granite|aya|sonar|opus|sonnet|haiku)/i;
function isModelFreeId(id) {
  return /\d/.test(id) || MODEL_FREE_PREFIX.test(id);
}

function parseAihubmixDoc(text) {
  const out = [];
  const seen = new Set();
  const re = /\b([a-z0-9][a-z0-9._-]*-free)\b/gi;
  let m;
  while ((m = re.exec(String(text || '')))) {
    const id = m[1].toLowerCase();
    if (id.length < 5 || seen.has(id) || !isModelFreeId(id)) continue;
    seen.add(id);
    out.push({ model_id: id });
  }
  return out;
}

// OpenRouter 公开模型接口：pricing 为 0 或 ID 以 :free 结尾
function parseOpenrouterApi(text) {
  let j;
  try { j = JSON.parse(String(text || '')); } catch (_) { return []; }
  const arr = Array.isArray(j.data) ? j.data : (Array.isArray(j.models) ? j.models : []);
  const out = [];
  const seen = new Set();
  for (const m of arr) {
    const id = String((m && (m.id || m.canonical_slug)) || '');
    if (!id || seen.has(id)) continue;
    const p = (m && m.pricing) || {};
    const zero = String(p.prompt) === '0' && String(p.completion) === '0';
    if (!zero && !/:free$/i.test(id)) continue;
    seen.add(id);
    out.push({ model_id: id });
  }
  return out;
}

const FREE_MODEL_PARSERS = {
  siliconflow: (detail) => parseSiliconCards(detail),
  'poixe-pricing': (detail) => parsePoixeRows(detail),
  'aihubmix-doc': (detail) => parseAihubmixDoc(detail),
  'openrouter-api': (detail) => parseOpenrouterApi(detail)
};

// TokenHub 领取弹窗的「全选（已选/总数）」标签
function parseSelectAllLabel(label) {
  const m = /全选[（(]\s*(\d+)\s*\/\s*(\d+)\s*[)）]/.exec(String(label || ''));
  if (!m) return null;
  return { selected: Number(m[1]), total: Number(m[2]) };
}

async function pageText() {
  const r = await bridgeExec({ step_id: 'fq-text', do: { action: 'frames_text' } }, 45000);
  if (!r.ok || !Array.isArray(r.detail)) return { text: '', url: null, error: r.error || null };
  const main = r.detail.find((f) => /^https?:/.test(f.url || '')) || r.detail[0] || {};
  const text = r.detail.map((f) => f.text || '').join('\n');
  return { text, url: main.url || null, title: main.title || '' };
}

async function runItem(item, opts = {}) {
  const out = { vendor: item.vendor, label: item.label, mode: item.mode, status: 'skipped', notes: item.notes || '' };
  if (!['inspect', 'claim', 'free_models'].includes(item.mode)) return out;
  if (!item.claim_url) { out.status = 'no_claim_url'; return out; }

  let tabId = null;
  let reused = false;
  if (opts.reuse) {
    const cur = await bridgeExec({ step_id: 'fq-current', do: { action: 'report' } }, 15000);
    const curUrl = cur && cur.detail && cur.detail.url;
    try {
      if (curUrl && new URL(curUrl).hostname === new URL(item.claim_url).hostname) reused = true;
    } catch (_) {}
  }
  if (!reused) {
    const open = await bridgeExec({ step_id: 'fq-open-' + item.vendor, do: { action: 'open', url: item.claim_url, new_tab: true } });
    if (!open.ok) { out.status = 'open_failed'; out.error = open.error; return out; }
    const m = /new_tab:(\d+)/.exec(String(open.detail || ''));
    tabId = m ? Number(m[1]) : null;
  }
  out.tab_id = tabId;
  out.reused = reused;

  const waitMs = Number(item.wait_ms || 4000);
  const deadline = Date.now() + waitMs;
  /* wait_for_text 支持字符串或数组：同一厂商不同入口/地域落到不同页面时，
     命中任一就绪标志即可，不必固定死等满 wait_ms（2026-12-05 TokenHub 实测）。 */
  const waitMarks = Array.isArray(item.wait_for_text)
    ? item.wait_for_text.filter(Boolean)
    : (item.wait_for_text ? [item.wait_for_text] : []);
  let page = { text: '', url: null };
  let reloadedOnAppError = false;
  do {
    await sleep(2000);
    page = await pageText();
    const ptext = String(page.text || '');
    /* 微前端首载偶发 preload/CSS 失败（百度千帆实测），刷新一次通常恢复；
       只重试一次，避免错误页反复刷新空转。 */
    if (!reloadedOnAppError && /无法加载子应用|Unexpected Application Error/.test(ptext)) {
      reloadedOnAppError = true;
      await bridgeExec({ step_id: 'fq-reload-app-error', do: { action: 'reload_tab' } }, 20000);
      continue;
    }
    if (waitMarks.length && waitMarks.some((m) => ptext.includes(m))) break;
  } while (Date.now() < deadline);
  out.url = page.url;

  // free_models：只做“免费模型清单”盘点，不领取、不点击
  if (item.mode === 'free_models') {
    const parser = item.parser || 'siliconflow';
    const fn = FREE_MODEL_PARSERS[parser];
    const extract = async () => {
      // 固定清单（策略型免费，如 Agnes 无限期免费）
      if (Array.isArray(item.static_models) && item.static_models.length) {
        return item.static_models.map((id) => ({ model_id: String(id) }));
      }
      let detail = null;
      if (item.api_url) {
        // 页面同源 API 取清单（如 OpenRouter /api/v1/models）
        const r = await bridgeExec({
          step_id: 'fq-api',
          do: { action: 'page_fetch', url: item.api_url, method: 'GET', limit: Number(item.api_limit || 3000000) }
        }, 60000);
        if (r.ok && r.detail) detail = r.detail.text;
      } else if (item.card_selector) {
        const r = await listCards(item.card_selector, { max: item.max_cards, textLimit: item.text_limit });
        if (r.ok) detail = r.detail;
      } else if (item.full_text) {
        const r = await readFullText();
        detail = r.text || '';
      } else {
        detail = page.text;
      }
      return fn && detail ? fn(detail) : [];
    };
    // 表格/长列表可能晚于 wait_ms 渲染：空结果持续轮询（多标签/后台页会明显变慢）
    const tries = Math.max(1, Number(item.retry_max || 6));
    let models = await extract();
    for (let i = 1; i < tries && !models.length; i++) {
      await sleep(4000);
      page = await pageText();
      models = await extract();
    }
    out.models = models;
    out.model_count = models.length;
    out.status = models.length ? 'models_listed' : 'inspect_failed';
    out.evidence = sanitize(page.text);
    if (!opts.keepTab) await closeTab(tabId, item.vendor);
    return out;
  }

  // 领取计数（如 TokenHub「已领资源（个） 3/66」），用于提交前后硬校验
  const counterRe = item.claim_counter ? new RegExp(item.claim_counter) : null;
  let beforeCount = null;
  if (counterRe) {
    const m = counterRe.exec(page.text);
    if (m) beforeCount = Number(m[1]);
  }

  let status = detectStatus(page.text, item);
  if (/login|signin|auth\/login/i.test(String(page.url || ''))) status = 'needs_login';
  if (item.mode === 'inspect' && status !== 'needs_login') status = 'inspected';

  if (status === 'needs_login') {
    out.status = 'needs_login';
    out.evidence = sanitize(page.text);
    if (!opts.keepTab) out.note = '登录后重跑（标签已保留）';
    return out; // 保留标签供人工登录
  }
  if (!opts.listOnly && !item.requires_model_selection && ['ineligible', 'no_rewards', 'claimed'].includes(status)) {
    out.status = status;
    out.evidence = sanitize(page.text);
    if (!opts.keepTab) await closeTab(tabId, item.vendor);
    return out;
  }

  const entries = Array.isArray(item.entry_text) ? item.entry_text : (item.entry_text ? [item.entry_text] : []);
  for (const entry of entries) {
    const c = await bridgeExec({ step_id: 'fq-entry-' + item.vendor, do: { action: 'dom_click', text: entry } }, 30000);
    if (c.ok) { await sleep(2500); page = await pageText(); status = detectStatus(page.text, item); break; }
  }

  if (opts.listOnly) {
    const mc = await listModelCards();
    const lc = (mc.ok && Array.isArray(mc.detail) && mc.detail.length) ? mc : await listChoices();
    out.status = 'models_listed';
    out.models = (lc.ok && Array.isArray(lc.detail)) ? lc.detail : [];
    out.evidence = sanitize(page.text);
    if (!opts.keepTab) await closeTab(tabId, item.vendor);
    return out;
  }

  if (item.requires_model_selection && opts.allModels) {
    // 全选：读取「全选（已选/总数）」→ 未全选则点全选，再交给下面的提交按钮
    const readSel = async () => {
      const lc = await listChoices();
      const labels = lc.ok && Array.isArray(lc.detail) ? lc.detail : [];
      return labels.map(parseSelectAllLabel).find(Boolean) || null;
    };
    const container = item.claim_dialog || '.user-activity-modal';
    const cats = Array.isArray(item.claim_categories) ? item.claim_categories : null;
    if (cats && cats.length) {
      // 分类逐个全选（语言/视觉/多模态/向量/语音），最后统一提交
      // 先等领取弹窗就绪（入口点击后渲染/接口可能较慢），失败则重试点「领取」
      let opened = false;
      for (let i = 0; i < 20; i++) {
        const lc = await listChoices();
        if (lc.ok && (lc.detail || []).some((x) => /全选/.test(x))) { opened = true; break; }
        if (i % 4 === 3) await bridgeExec({ step_id: 'fq-entry-retry', do: { action: 'dom_click', text: '领取' } }, 30000);
        await sleep(1000);
      }
      if (!opened) {
        out.status = 'models_not_found';
        out.evidence = sanitize((await pageText()).text);
        if (!opts.keepTab) await closeTab(tabId, item.vendor);
        return out;
      }
      // 页面首屏过慢时首次抓不到计数：弹窗就绪后再补抓一次
      if (beforeCount === null && counterRe) {
        const p2 = await pageText();
        const m2 = counterRe.exec(p2.text);
        if (m2) beforeCount = Number(m2[1]);
      }
      const catResults = [];
      for (const cat of cats) {
        const ci = await bridgeExec({ step_id: 'fq-cat', do: { action: 'click_in', container, text: cat } }, 30000);
        if (!ci.ok) { catResults.push({ category: cat, error: ci.error || 'click_failed' }); continue; }
        let sel = null;
        for (let i = 0; i < 8; i++) { // 分类内容异步加载：等 total>0
          await sleep(1000);
          const s = await readSel();
          if (s && s.total > 0) { sel = s; break; }
          if (s) sel = s;
        }
        if (!sel) { catResults.push({ category: cat, error: 'no_label' }); continue; }
        if (sel.total === 0) { catResults.push({ category: cat, selected: 0, total: 0 }); continue; }
        if (sel.selected < sel.total) {
          const c = await clickContains('全选');
          if (c.ok) await sleep(1500);
          sel = (await readSel()) || sel;
        }
        catResults.push({ category: cat, selected: sel.selected, total: sel.total });
      }
      out.claim_categories = catResults;
      out.selected_models = 'ALL';
      const agg = catResults.reduce((a, r) => {
        if (r.total) { a.selected += r.selected; a.total += r.total; }
        return a;
      }, { selected: 0, total: 0 });
      out.selection = agg.total ? `${agg.selected}/${agg.total}` : null;
      if (!agg.total) {
        // 至少读到一个「0/0」品类标签 → 真的没有可领模型；全是 no_label 才按页面异常处理。
        const sawZero = catResults.some((r) => Number.isFinite(r.total) && r.total === 0);
        out.status = sawZero ? 'no_rewards' : 'models_not_found';
        out.evidence = sanitize(page.text);
        if (!opts.keepTab) await closeTab(tabId, item.vendor);
        return out;
      }
      await sleep(800);
    } else {
      let sel = null;
      for (let i = 0; i < 5 && !sel; i++) { // 弹窗动画/接口加载：轮询「全选」标签
        sel = await readSel();
        if (!sel) await sleep(2000);
      }
      if (sel && sel.selected < sel.total) {
        const c = await clickContains('全选');
        if (c.ok) await sleep(2000);
        sel = (await readSel()) || sel;
      }
      out.selected_models = 'ALL';
      out.selection = sel ? `${sel.selected}/${sel.total}` : null;
      if (!sel) {
        out.status = 'models_not_found';
        out.evidence = sanitize(page.text);
        if (!opts.keepTab) await closeTab(tabId, item.vendor);
        return out;
      }
      if (sel.total === 0) {
        out.status = 'no_rewards'; // 全选（0/0）：没有可领模型，不是页面故障
        out.evidence = sanitize(page.text);
        if (!opts.keepTab) await closeTab(tabId, item.vendor);
        return out;
      }
      if (sel.selected === 0) {
        out.status = 'models_not_found';
        out.evidence = sanitize(page.text);
        if (!opts.keepTab) await closeTab(tabId, item.vendor);
        return out;
      }
    }
  } else if (item.requires_model_selection) {
    const models = Array.isArray(opts.models) ? opts.models.filter(Boolean) : [];
    if (!models.length) {
      const mc = await listModelCards();
      const lc = (mc.ok && Array.isArray(mc.detail) && mc.detail.length) ? mc : await listChoices();
      out.status = 'models_required';
      out.models = (lc.ok && Array.isArray(lc.detail)) ? lc.detail : [];
      out.evidence = sanitize(page.text);
      if (!opts.keepTab) await closeTab(tabId, item.vendor);
      return out;
    }
    const clicked = [];
    for (const m of models) {
      const c = await clickContains(m);
      if (c.ok) clicked.push(m);
    }
    if (!clicked.length) {
      const lc = await listChoices();
      out.status = 'models_not_found';
      out.models = (lc.ok && Array.isArray(lc.detail)) ? lc.detail : [];
      out.evidence = sanitize(page.text);
      if (!opts.keepTab) await closeTab(tabId, item.vendor);
      return out;
    }
    out.selected_models = clicked;
    await sleep(1500);
  }

  if (item.mode === 'claim' && Array.isArray(item.claim_text)) {
    let clicked = false;
    for (const text of item.claim_text) {
      const c = await bridgeExec({ step_id: 'fq-claim-' + item.vendor, do: { action: 'dom_click', text } }, 30000);
      if (!c.ok || c.detail === false) continue;
      clicked = true;
      await sleep(3000);
      page = await pageText();
      status = detectStatus(page.text, item);
      if (['claimed', 'already', 'no_rewards'].includes(status)) break;
    }
    if (!clicked) {
      status = status === 'needs_login' ? status : 'claim_button_not_found';
    } else {
      // 提交接口/成功弹窗可能晚于固定 sleep：再轮询最多 10s
      for (let i = 0; i < 5 && !['claimed', 'already', 'no_rewards'].includes(status); i++) {
        await sleep(2000);
        page = await pageText();
        status = detectStatus(page.text, item);
      }
      // 成功弹窗会挡住页面计数：先「确定」，再「暂不领取」关闭领取弹窗
      if (/恭喜|已成功领取/.test(page.text)) {
        await bridgeExec({ step_id: 'fq-claim-ok', do: { action: 'dom_click', text: '确定' } }, 10000);
        await sleep(1200);
      }
      await bridgeExec({ step_id: 'fq-claim-dismiss', do: { action: 'dom_click', text: '暂不领取' } }, 10000);
      await sleep(800);
      page = await pageText();
      if (counterRe) {
        const m = counterRe.exec(page.text);
        if (m) {
          out.claimed_count = `${m[1]}/${m[2]}`;
          if (beforeCount !== null && Number(m[1]) > beforeCount) status = 'claimed';
          else if (beforeCount !== null && Number(m[1]) === beforeCount) status = 'already';
        }
      }
      if (!['claimed', 'already', 'no_rewards'].includes(status)) status = 'clicked_unknown';
    }
  } else if (item.mode === 'inspect') {
    status = 'inspected';
  }

  out.status = status;
  out.evidence = sanitize(page.text);
  if (!opts.keepTab) await closeTab(tabId, item.vendor);
  return out;
}

function resultPath() {
  return path.join(cfg.appDir(), 'free-quota-claims.json');
}

function saveResults(results) {
  const file = resultPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    let prev = [];
    try { prev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) {}
    if (!Array.isArray(prev)) prev = [];
    prev.push({ at: new Date().toISOString(), results });
    fs.writeFileSync(file, JSON.stringify(prev.slice(-50), null, 2) + '\n', { mode: 0o600 });
  } catch (_) {}
  return file;
}

module.exports = {
  CATALOG_PATH, loadCatalog, detectStatus, sanitize, runItem, saveResults, resultPath,
  parseSiliconCards, parsePoixeRows, parseAihubmixDoc, parseOpenrouterApi, parseSelectAllLabel, FREE_MODEL_PARSERS
};
