'use strict';

/* 同类视频发现候选表（与队列分离，避免发现任务误发）。
   链路：video engage discover（只读抓取）→ engage-candidates.json（status=pending）
        → video engage candidates approve <ids>（转为 source=discover 的互动任务入队）。
   边界：候选不会自动入队；未 approve 的候选永远不产生队列任务。 */

const path = require('path');
const crypto = require('crypto');
const userconfig = require('./userconfig');
const videoengage = require('./videoengage');
const { readJson, writeJsonAtomic, normUrl } = require('./engageutil');

const SEARCH_URLS = {
  douyin: (q) => 'https://www.douyin.com/search/' + encodeURIComponent(q) + '?type=video',
  xiaohongshu: (q) => 'https://www.xiaohongshu.com/search_result?keyword=' + encodeURIComponent(q),
  bilibili: (q) => 'https://search.bilibili.com/all?keyword=' + encodeURIComponent(q),
  kuaishou: (q) => 'https://www.kuaishou.com/search/video?searchKey=' + encodeURIComponent(q),
};

const DRAFT_TEMPLATES = [
  '这个思路挺实用，收藏了',
  '讲得清楚，学到了',
  '同感，先码住慢慢看',
  '细节到位，受教了',
];

function candidatesFile() { return path.join(userconfig.home(), 'engage-candidates.json'); }
function loadCandidates() { const a = readJson(candidatesFile(), []); return Array.isArray(a) ? a : []; }
function saveCandidates(a) { writeJsonAtomic(candidatesFile(), a); }
function nowIso() { return new Date().toISOString(); }

function candidateId(platform, url) {
  return 'cd-' + crypto.createHash('sha1').update(String(platform) + '|' + normUrl(url)).digest('hex').slice(0, 12);
}

function buildSearchUrl(platform, { query = '', hashtag = '' } = {}) {
  const fn = SEARCH_URLS[platform];
  if (!fn) throw new Error('平台不支持 discover：' + platform);
  const q = hashtag ? '#' + String(hashtag).replace(/^#/, '') : String(query || '');
  if (!q.trim()) throw new Error('discover 需要 --query 或 --hashtag');
  return fn(q);
}

function draftTexts(n) {
  const k = Math.max(1, Number(n || 1));
  return DRAFT_TEMPLATES.slice(0, k);
}

// items: [{url,title,author}]，来自只读 discover 抓取。
function addCandidates(platform, items, { query = '', hashtag = '', dryRun = false, suggestCount = 1 } = {}) {
  const list = loadCandidates();
  const seen = new Set(list.map((c) => c.platform + '|' + normUrl(c.url)));
  const added = [], skipped = [];
  for (const it of items || []) {
    const url = String((it && it.url) || '').trim();
    if (!/^https?:\/\//i.test(url)) { skipped.push({ url, reason: 'invalid_url' }); continue; }
    const k = platform + '|' + normUrl(url);
    if (seen.has(k)) { skipped.push({ url, reason: 'duplicate' }); continue; }
    seen.add(k);
    const cand = {
      id: candidateId(platform, url),
      platform, url,
      title: String((it && it.title) || '').trim(),
      author: String((it && it.author) || '').trim(),
      query, hashtag,
      action: it && it.target_comment_id ? 'reply' : 'comment',
      target_comment_id: (it && it.target_comment_id) || undefined,
      suggested: draftTexts(suggestCount),
      status: 'pending',
      created_at: nowIso(), updated_at: nowIso(),
    };
    added.push(cand);
    if (!dryRun) list.push(cand);
  }
  if (!dryRun && added.length) saveCandidates(list);
  return { added, skipped, file: candidatesFile() };
}

function listCandidates({ status } = {}) {
  let list = loadCandidates();
  if (status) {
    const want = new Set(String(status).split(',').map((s) => s.trim()));
    list = list.filter((c) => want.has(c.status));
  }
  return list;
}

function parseIds(ids) {
  const arr = Array.isArray(ids) ? ids : String(ids || '').split(',');
  return [...new Set(arr.map((s) => String(s || '').trim()).filter(Boolean))];
}

// 人工审批：把 pending 候选转成 source=discover 的 comment/reply 任务入队。
function approveCandidates(ids, opts = {}) {
  const want = new Set(parseIds(ids));
  if (!want.size) throw new Error('approve 需要候选 id（回调）');
  const accounts = opts.accounts && opts.accounts.length ? opts.accounts : ['default'];
  const approval = opts.approval || 'approved';
  const texts = Array.isArray(opts.texts) && opts.texts.length ? opts.texts : null;
  const dryRun = !!opts.dryRun;
  const list = loadCandidates();
  const results = [];
  for (const id of want) {
    const c = list.find((x) => x.id === id);
    if (!c) { results.push({ id, ok: false, reason: 'not_found' }); continue; }
    if (c.status !== 'pending') { results.push({ id, ok: false, reason: 'status_' + c.status }); continue; }
    if (c.action === 'reply' && !c.target_comment_id) {
      results.push({ id, ok: false, reason: 'missing_target_comment_id' });
      continue;
    }
    let spec;
    try {
      spec = videoengage.expandSpec({
        platform: c.platform, url: c.url, accounts, like: false,
        comment: texts || c.suggested,
        reply_comment_id: c.action === 'reply' ? c.target_comment_id : undefined,
      }, { approval, source: 'discover' });
    } catch (e) {
      results.push({ id, ok: false, reason: String((e && e.message) || e) });
      continue;
    }
    // 已有同 key 的 draft 任务（来自 add --from-candidates）：直接转为 approved，不重复入队。
    const q = videoengage.loadQueue();
    const promoted = [];
    const toAdd = [];
    for (const j of spec) {
      const key = videoengage.keyFor(j.platform, j.url, j.account, j.action, j.text, j.reply_target);
      const ex = q.find((x) => x.key === key);
      if (ex) {
        if (ex.status === 'pending' && ex.approval !== 'approved') {
          if (!dryRun) { ex.approval = approval; ex.updated_at = nowIso(); }
          promoted.push(ex);
        }
      } else {
        toAdd.push(j);
      }
    }
    if (!dryRun && promoted.length) videoengage.saveQueue(q);
    const r = videoengage.addJobs(toAdd, { dryRun });
    const all = r.added.map((x) => ({ id: x.id, action: x.action, account: x.account, text: x.text }))
      .concat(promoted.map((x) => ({ id: x.id, action: x.action, account: x.account, text: x.text, promoted: true })));
    if (!dryRun) {
      c.status = 'approved';
      c.approved_at = nowIso();
      c.updated_at = nowIso();
      c.queued = all.map((x) => x.id);
    }
    results.push({ id, ok: true, added: all, skipped: r.skipped });
  }
  if (!dryRun) saveCandidates(list);
  return { results, file: candidatesFile() };
}

function rejectCandidates(ids, opts = {}) {
  const want = new Set(parseIds(ids));
  if (!want.size) throw new Error('reject 需要候选 id');
  const dryRun = !!opts.dryRun;
  const list = loadCandidates();
  const changed = [];
  const missing = [];
  for (const id of want) {
    const c = list.find((x) => x.id === id);
    if (!c) { missing.push(id); continue; }
    if (c.status !== 'pending') { missing.push(id); continue; }
    if (!dryRun) { c.status = 'rejected'; c.updated_at = nowIso(); }
    changed.push(c.id);
  }
  if (!dryRun && changed.length) saveCandidates(list);
  return { rejected: changed, missing, dryRun };
}

module.exports = {
  SEARCH_URLS, candidatesFile, loadCandidates, saveCandidates, candidateId,
  buildSearchUrl, draftTexts, addCandidates, listCandidates, approveCandidates, rejectCandidates, parseIds,
};
