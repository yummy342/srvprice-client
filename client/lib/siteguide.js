'use strict';

// 建站方案（site.guide）：只读消费建小站（jxz）的公开接口，产出
// 意图分流 → 收款渠道 → 模板建议（未实测的诚实标未实测）→ 上线前检查清单 → 建站管路。
// 不代登录、不代下单；数据日随接口返回，调用方不要自己猜。
// 公开端点挂在 /jxz/api/ 下（与站点前端同一份数据），见 jxz-backend/docs/API.md。

const site = require('./site');

const JXZ_PREFIX = '/jxz/api';
const WEB_URL = 'https://www.srvprice.com/jxz/';
// /intent/options 的 goals 只有 code + aliases（没有 label 字段），这里补人读标签
const GOAL_LABELS = {
  store: '海外独立站 / 卖货',
  show: '官网展示 / 落地页',
  blog: '博客内容站',
  docs: '文档站',
  cn: '中文站',
  ai: 'AI 前端',
};

function jxz(pathAndQuery, opts = {}) {
  return site.fetchJson(JXZ_PREFIX + pathAndQuery, opts);
}

// 中文原值 / 别名 / 枚举码都收，返回枚举码；认不出返回 null（不硬猜）。
function pickOption(options, raw) {
  const v = String(raw == null ? '' : raw).trim().toLowerCase();
  if (!v) return null;
  const list = Array.isArray(options) ? options : [];
  for (const o of list) {
    if (String(o.code || '').toLowerCase() === v) return o.code;
    const names = [o.label, ...(o.aliases || [])].filter(Boolean).map((x) => String(x).toLowerCase());
    if (names.includes(v)) return o.code;
  }
  // 「香港公司主体」这类长说法：别名被包含也算命中，最长别名优先；同长度取更靠后的命中，仍打平就不猜
  let hit = null;
  let hitLen = 0;
  let hitPos = -1;
  let tie = false;
  for (const o of list) {
    for (const a of (o.aliases || []).map((x) => String(x).toLowerCase())) {
      if (a.length < 2) continue;
      const pos = v.lastIndexOf(a);
      if (pos < 0) continue;
      if (a.length > hitLen || (a.length === hitLen && pos > hitPos)) {
        hit = o.code; hitLen = a.length; hitPos = pos; tie = false;
      } else if (a.length === hitLen && pos === hitPos && o.code !== hit) {
        tie = true;
      }
    }
  }
  return tie ? null : hit;
}

function renderPipeline(r) {
  const lines = ['建站流程（建小站 ' + ((r.pipeline && r.pipeline.version) || '-') + '）：'];
  for (const s of (r.pipeline && r.pipeline.steps) || []) {
    lines.push(`  ${s.index}. ${s.title}（${s.actor || '-'}${s.needs_evidence ? '，要留证据' : ''}${s.rollback_point ? '，有回滚点' : ''}）`);
  }
  return lines;
}

function slimTemplate(t) {
  return {
    id: t.id,
    name: t.name,
    cat: t.cat || null,
    cat_label: t.cat_label || null,
    desc: t.desc || '',
    deploy: t.deploy || t.runtime || null,
    checkout: !!t.checkout,
    region: t.region || null,
    price: t.price ? { free_or_paid: t.price.free_or_paid || null, amount: t.price.amount == null ? null : t.price.amount, currency: t.price.currency || null, source: t.price.source || null } : null,
    tested: !!t.tested,
    recommendable: !!t.recommendable,
    last_tested_at: t.last_tested_at || null,
    limits: t.limits || '',
    note: t.note || '',
  };
}

function slimPayment(p) {
  return {
    id: p.id,
    name: p.name,
    desc: p.desc || '',
    requires_business: !!p.requires_business,
    subject: p.subject || null,
  };
}

function buildText(r) {
  const lines = [];
  const intent = r.intent || {};
  lines.push(`建站方案${r.as_of && r.as_of.templates ? `（建小站数据日 ${r.as_of.templates}）` : ''}`);
  if (intent.subject_label || intent.goal_label) {
    lines.push(`意图：${intent.subject_label || intent.subject || '未定'} / ${intent.goal_label || intent.goal || '未定'}`
      + (intent.target_country ? ` / 目标国 ${intent.target_country}` : ''));
  }
  if (r.missing && r.missing.length) {
    lines.push('');
    lines.push('先回答这几项（用 --subject / --goal 传入，中文原值也行）：');
    if (r.missing.includes('subject')) {
      lines.push('  主体：' + (r.options.subjects || []).map((o) => `${o.code}=${o.label}（${(o.aliases || []).join('/')}）`).join('；'));
    }
    if (r.missing.includes('goal')) {
      lines.push('  用途：' + (r.options.goals || []).map((o) => `${o.code}（${(o.aliases || []).join('/')}）`).join('；'));
    }
    if (r.invalid && r.invalid.length) lines.push('  认不出的值：' + r.invalid.join('、'));
    lines.push('  说明：主体还没定的话，独立站先定主体，再选模板和收款。');
    lines.push('');
    lines.push(...renderPipeline(r));
    lines.push('');
    lines.push(`下一步：${r.next ? r.next.web : WEB_URL}`);
    return lines.join('\n');
  }
  if (intent.branch === 'decide_subject_first') {
    lines.push('');
    lines.push('必须先定主体：' + (intent.branch_message || '独立站先定主体，才能推荐模板和收款。'));
    lines.push('  主体选项：' + (r.options.subjects || []).map((o) => `${o.label}（${(o.aliases || []).slice(0, 3).join('/')}）`).join('；'));
    lines.push('  定好主体后用 --subject 重跑。');
  }
  if (r.payments && r.payments.length) {
    lines.push('');
    lines.push(`收款渠道（按主体 ${intent.subject_label || intent.subject} 过滤，共 ${r.payments.length} 个；开通要本人过 KYC/审核）：`);
    for (const p of r.payments) {
      lines.push(`  - ${p.name}：${p.desc}${p.requires_business ? '（企业主体）' : ''}`);
    }
  } else if (intent.branch !== 'decide_subject_first') {
    lines.push('');
    lines.push('收款渠道：当前主体可能没有可用线上收款（按主体过滤后为空）。');
  }
  const tpl = r.template || {};
  if (intent.branch !== 'decide_subject_first') {
    lines.push('');
    lines.push('模板建议：');
    if ((tpl.recommended || []).length) {
      lines.push(`  可默认推荐（已实测且未过期，${tpl.recommended.length} 套）：`);
      for (const t of tpl.recommended) lines.push(`  - ${t.name}（${t.id}，${t.cat_label || ''}，${t.deploy || '-'}，${t.price && t.price.free_or_paid === 'free' ? '免费' : (t.price ? (t.price.amount == null ? '?' : t.price.amount) + ' ' + (t.price.currency || '') : '价格待确认')}）`);
    } else {
      lines.push(`  暂无已实测模板可进默认推荐（可默认推荐 0 套）。`);
    }
    if ((tpl.fallback || []).length) {
      lines.push(`  下面是未实测候选（${tpl.fallback.length} 套，只作参考，上线前要按实测结果来）：`);
      for (const t of tpl.fallback) {
        lines.push(`  - ${t.name}（${t.id}，${t.cat_label || ''}，${t.deploy || '-'}${t.limits ? '，限制：' + t.limits : ''}）${t.tested ? '' : ' [未实测]'}`);
      }
    }
    if (tpl.fallback_note) lines.push('  注：' + tpl.fallback_note);
  }

  const cl = r.checklist || {};
  const unavail = r.unavailable || [];
  if (unavail.includes('compliance')) {
    lines.push('');
    lines.push('上线前检查清单：数据没取到（不是没有门禁，稍后重试）。');
  } else if (cl.content_items && cl.content_items.length) {
    lines.push('');
    lines.push(`上线前检查清单（内容合规门禁，${cl.content_items.length} 项，没确认不能上线投放）：`);
    for (const c of cl.content_items) lines.push(`  - ${c.label}：${c.gate || '上线前必须确认'}`);
  }
  if (cl.pages && cl.pages.length) {
    lines.push(`  待填页面（${cl.pages.length} 页）：` + cl.pages.map((p) => p.label).join('、'));
    if (cl.disclaimer) lines.push('  注：' + cl.disclaimer);
  }
  if (r.cost && r.cost.specials && r.cost.specials.length) {
    lines.push('');
    lines.push(`服务器成本参考（建小站特价，数据日 ${r.cost.data_date || '?'}，${r.cost.checked_range || ''}；首年与续费分开看）：`);
    for (const s of r.cost.specials.slice(0, 6)) {
      lines.push(`  - ${s.vendor} ${s.name} ${s.cfg || ''}：${s.price}${s.renew ? '（' + s.renew + '）' : ''}${s.verified ? '' : ' [本周未复核]'}`);
    }
    if (r.cost.specials.length > 6) lines.push(`  …共 ${r.cost.specials.length} 条，完整看 ${WEB_URL} 特价页`);
  } else if (unavail.includes('specials')) {
    lines.push('');
    lines.push('服务器成本参考：特价数据没取到，稍后重试。');
  }
  if (r.cost && r.cost.infra_free && r.cost.infra_free.length) {
    lines.push(`  常驻免费档：` + r.cost.infra_free.map((x) => x.name).join('、'));
  } else if (unavail.includes('infra')) {
    lines.push('  常驻免费档：数据没取到。');
  }
  lines.push('');
  lines.push(...renderPipeline(r));
  lines.push('');
  lines.push('人工门：登录/短信/实名/付款/备案/KYC/审核/提审全部由你本人完成，不代过。');
  lines.push(`下一步：去 ${(r.next && r.next.web) || WEB_URL} 选模板建任务；或本机跑 srvprice-client（client 桥/命令见建小站客户端页）。`);
  return lines.join('\n');
}

// guide({subject, goal, country, baseUrl?, timeoutMs?}) → 结构化结果 + text
async function guide(args = {}) {
  const opts = { baseUrl: args.baseUrl, timeoutMs: args.timeoutMs || 20000 };
  const meta = await jxz('/meta', opts).catch(() => null);
  const optsRes = await jxz('/intent/options', opts);
  const pipeline = await jxz('/catalog/pipeline', opts).catch(() => ({ version: null, steps: [] }));

  const subject = pickOption(optsRes.subjects, args.subject);
  const goal = pickOption(optsRes.goals, args.goal);
  const subjectType = pickOption(optsRes.subject_types, args.subject_type);
  const missing = [];
  const invalid = [];
  if (!subject) { missing.push('subject'); if (String(args.subject || '').trim()) invalid.push('subject=' + args.subject); }
  if (!goal) { missing.push('goal'); if (String(args.goal || '').trim()) invalid.push('goal=' + args.goal); }

  const base = {
    ok: true,
    as_of: (meta && meta.data_dates) || null,
    intent: {
      subject: subject || null,
      subject_label: ((optsRes.subjects || []).find((o) => o.code === subject) || {}).label || null,
      goal: goal || null,
      goal_label: ((optsRes.goals || []).find((o) => o.code === goal) || {}).label || GOAL_LABELS[goal] || null,
      subject_type: subjectType || null,
      target_country: String(args.country || '').trim() || null,
    },
    options: { subjects: optsRes.subjects || [], goals: optsRes.goals || [], subject_types: optsRes.subject_types || [] },
    pipeline: { version: pipeline.version || null, steps: pipeline.steps || [] },
    next: { web: WEB_URL },
  };
  if (missing.length) {
    base.missing = missing;
    if (invalid.length) base.invalid = invalid;
    base.text = buildText(base);
    return base;
  }

  const [rec, compliance, specials, infra] = await Promise.all([
    jxz('/recommendations?subject=' + encodeURIComponent(subject) + '&goal=' + encodeURIComponent(goal)
      + (base.intent.target_country ? '&country=' + encodeURIComponent(base.intent.target_country) : ''), opts),
    jxz('/catalog/compliance-pages?subject=' + encodeURIComponent(subject), opts).catch(() => null),
    jxz('/catalog/specials', opts).catch(() => null),
    jxz('/catalog/infra', opts).catch(() => null),
  ]);

  base.intent.branch = rec.branch || null;
  base.intent.branch_message = rec.message || null;
  base.unavailable = [];
  if (!compliance) base.unavailable.push('compliance');
  if (!specials) base.unavailable.push('specials');
  if (!infra) base.unavailable.push('infra');
  base.template = {
    branch: rec.branch || null,
    branch_message: rec.message || null,
    recommendable_count: rec.recommendable_count == null ? (rec.recommended || []).length : rec.recommendable_count,
    recommended: (rec.recommended || []).map(slimTemplate),
    fallback: (rec.fallback || []).map(slimTemplate),
    fallback_note: rec.fallback_note || '',
  };
  base.payments = (rec.payments || []).map(slimPayment);
  base.checklist = compliance ? {
    data_date: compliance.data_date || null,
    disclaimer: compliance.disclaimer || '',
    pages: (compliance.pages || []).map((p) => ({ key: p.key, label: p.label, required_fields: p.required_fields || [], note: p.note || '' })),
    content_items: (compliance.content_items || []).map((c) => ({ key: c.key, label: c.label, gate: c.gate || '' })),
  } : null;
  base.cost = {
    specials: specials ? (specials.items || []).map((s) => ({
      vendor: s.vendor, name: s.name, cfg: s.cfg || '', area: s.area || null,
      price: s.price, renew: s.renew || '', verified: !!s.verified,
    })) : [],
    data_date: specials ? specials.data_date || null : null,
    checked_range: specials ? specials.checked_range || null : null,
    infra_free: infra ? (infra.permanent_free || []).map((x) => ({ id: x.id, name: x.name, note: x.note || '' })) : [],
  };
  base.text = buildText(base);
  return base;
}

module.exports = { guide, pickOption };
