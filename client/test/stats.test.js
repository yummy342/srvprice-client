'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const stats = require('../lib/stats');
const { devtoArticles } = require('../lib/statsapi');

test('extractStats：row_end_re 截到本行，不把下一行的“未通过”算进来', () => {
  const sc = {
    audit: [{ re: '未通过', status: 'rejected' }, { re: '已发布', status: 'passed' }],
    row_end_re: '编辑',
    view_re: '阅读\\s*([0-9]+)',
  };
  const segs = stats.makeSegs([
    '我的文章标题一二三四五六 已发布 阅读 12 编辑 下一篇标题一二三四五六 未通过 阅读 0',
  ]);
  const r = stats.extractStats(sc, segs, '我的文章标题一二三四五六');
  assert.equal(r.audit, 'passed');
  assert.equal(r.views, 12);
});

test('extractStats：审核规则级联、audit_default、两者都没有时返回 null', () => {
  const withRule = {
    audit: [{ re: '未通过', status: 'rejected' }, { re: '已发布', status: 'passed' }],
    view_re: '阅读(\\d+)',
  };
  const r1 = stats.extractStats(withRule, stats.makeSegs(['标题一二三四五六七八 已发布 阅读3']), '标题一二三四五六七八');
  assert.deepEqual(r1, { audit: 'passed', views: 3, violation: '' });

  const withDefault = { audit: [], audit_default: 'passed' };
  const r2 = stats.extractStats(withDefault, stats.makeSegs(['标题一二三四五六七八']), '标题一二三四五六七八');
  assert.equal(r2.audit, 'passed');
  assert.equal(r2.views, null);

  const r3 = stats.extractStats({}, stats.makeSegs(['标题一二三四五六七八']), '标题一二三四五六七八');
  assert.equal(r3, null);
});

test('extractStats：非法审核正则被吞掉，不影响其余抽取', () => {
  const sc = {
    audit: [{ re: '[', status: 'rejected' }],
    audit_default: 'passed',
    view_re: '阅读(\\d+)',
  };
  const r = stats.extractStats(sc, stats.makeSegs(['标题一二三四五六七八 阅读7']), '标题一二三四五六七八');
  assert.equal(r.audit, 'passed');
  assert.equal(r.views, 7);
});

test('extractStats：标题过短/空文本时不乱匹配', () => {
  assert.equal(stats.extractStats({}, stats.makeSegs(['abc']), 'abc'), null);
  assert.equal(stats.extractStats({}, [], '标题一二三四五六七八'), null);
});

test('extractStats：audit_chars 限定了审核判定窗口（防止吃到下一行状态）', () => {
  const sc = {
    audit: [{ re: '未通过', status: 'rejected' }],
    audit_default: 'passed',
    audit_chars: 20,
  };
  // 20 字内没有“未通过”，后面才有
  const segs = stats.makeSegs(['标题一二三四五六七八九十甲乙丙丁戊己庚辛 未通过']);
  const r = stats.extractStats(sc, segs, '标题一二三四五六七八九十甲乙丙丁戊己庚辛');
  assert.equal(r.audit, 'passed');
});

test('parseTabId：从 open 的 detail 里取 tab id', () => {
  assert.equal(stats.parseTabId('new_tab:1025858012 https://x'), 1025858012);
  assert.equal(stats.parseTabId(''), null);
  assert.equal(stats.parseTabId('tab:1 navigated'), null);
});

test('isPublicHttpsUrl：只放行公网 https', () => {
  assert.equal(stats.isPublicHttpsUrl('https://example.com/a'), true);
  assert.equal(stats.isPublicHttpsUrl('https://172.32.0.1/a'), true);
  assert.equal(stats.isPublicHttpsUrl('http://example.com/a'), false);
  assert.equal(stats.isPublicHttpsUrl('https://127.0.0.1/a'), false);
  assert.equal(stats.isPublicHttpsUrl('https://10.1.2.3/a'), false);
  assert.equal(stats.isPublicHttpsUrl('https://192.168.1.2/a'), false);
  assert.equal(stats.isPublicHttpsUrl('https://172.16.0.1/a'), false);
  assert.equal(stats.isPublicHttpsUrl('https://localhost/a'), false);
  assert.equal(stats.isPublicHttpsUrl('not a url'), false);
});

test('devtoArticles：分页取到不足 100 条即停', async () => {
  const calls = [];
  const fake = async (url) => {
    calls.push(url);
    if (/page=1$/.test(url)) return Array.from({ length: 100 }, (_, i) => ({ title: 't' + i }));
    return [{ title: 'last' }];
  };
  const all = await devtoArticles('key', 'https://dev.to/api/articles/me', fake);
  assert.equal(all.length, 101);
  assert.equal(calls.length, 2);
  assert.match(calls[0], /per_page=100&page=1$/);
});

test('devtoArticles：endpoint 覆盖、非数组与缺 key 时报错', async () => {
  const urls = [];
  const fake = async (url) => { urls.push(url); return []; };
  await devtoArticles('key', 'https://example.test/me?x=1', fake);
  assert.match(urls[0], /^https:\/\/example\.test\/me\?x=1&per_page=100&page=1$/);

  await assert.rejects(() => devtoArticles('key', '', async () => ({ nope: 1 })), /格式异常/);
  await assert.rejects(() => devtoArticles('', '', fake), /缺少 DEVTO_API_KEY/);
});
