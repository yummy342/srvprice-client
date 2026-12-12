'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fq = require('../lib/freequota');

test('freequota：目录可加载且优先批存在', () => {
  const c = fq.loadCatalog();
  assert.ok(c.items.length >= 4);
  const ids = c.items.map((x) => x.vendor);
  for (const v of ['bailian', 'qiniu', 'zhipu', 'ark']) assert.ok(ids.includes(v), `${v} missing`);
  const bailian = c.items.find((x) => x.vendor === 'bailian');
  assert.strictEqual(bailian.mode, 'inspect');
  assert.ok(bailian.claim_url);
});

test('freequota：状态识别', () => {
  assert.strictEqual(fq.detectStatus('领取成功，已发放到账户', { mode: 'claim' }), 'claimed');
  assert.strictEqual(fq.detectStatus('可领取 0 / 0 累计 Token', { mode: 'claim' }), 'no_rewards');
  assert.strictEqual(fq.detectStatus('0款模型免费体验 新用户福利 全选（0/0） 暂无数据 立即领取', { mode: 'claim' }), 'no_rewards');
  assert.strictEqual(fq.detectStatus('暂无数据', { mode: 'claim' }), 'not_found'); // 无免费语境不误判
  assert.strictEqual(fq.detectStatus('仅限个人用户，暂不支持企业用户', { mode: 'claim' }), 'ineligible');
  assert.strictEqual(fq.detectStatus('扫码登录', { mode: 'claim' }), 'needs_login');
  assert.strictEqual(fq.detectStatus('剩余额度 1M', { mode: 'inspect' }), 'inspected');
  assert.strictEqual(fq.detectStatus('随便什么', { mode: 'claim' }), 'not_found');
});

test('freequota：sanitize 去掉 key 形状', () => {
  const s = fq.sanitize('token sk-abc123456789 and eyJhbGciOiJIUzI1NiJ9.payload');
  assert.ok(!/sk-abc123456789/.test(s));
  assert.ok(!/eyJhbGci/.test(s));
});

test('freequota：free_models 目录配置完整', () => {
  const c = fq.loadCatalog();
  for (const v of ['silicon', 'aihubmix', 'poixe']) {
    const item = c.items.find((x) => x.vendor === v);
    assert.ok(item, `${v} missing`);
    assert.strictEqual(item.mode, 'free_models');
    assert.ok(item.parser, `${v} 缺 parser`);
    assert.ok(fq.FREE_MODEL_PARSERS[item.parser], `${v} parser 未实现`);
  }
  const or = c.items.find((x) => x.vendor === 'openrouter');
  assert.ok(or && or.api_url, 'openrouter 缺 api_url');
  assert.ok(fq.FREE_MODEL_PARSERS[or.parser], 'openrouter parser 未实现');
  const agnes = c.items.find((x) => x.vendor === 'agnes');
  assert.ok(agnes && Array.isArray(agnes.static_models) && agnes.static_models.length >= 3, 'agnes 缺 static_models');
  for (const v of ['qianfan', 'xunfei', 'cohere', 'mistral', 'api2d', 'novita', 'modelverse', 'dmx', 'claude']) {
    assert.ok(c.items.some((x) => x.vendor === v), `${v} missing`);
  }
});

test('freequota：SiliconFlow 卡片解析（Free/限时免费，排除描述里的 Classifier-Free）', () => {
  const cards = [
    { text: 'New | 限时免费 XingChenAGI/Xing4.1-Preview 天翼 AI … 对话 Tools 285B' },
    { text: 'New XingChenAGI/Xing4.0-29B 天翼 AI … 对话 Tools 29B 256K Free MoE 推理模型' },
    { text: 'Tongyi-MAI/Z-Image 造相 … 支持完整的 Classifier-Free Guidance（CFG）… 生图 5B' },
    { text: '⚡️ 1017 deepseek-ai/DeepSeek-V4.1-Flash DeepSeek … 对话 Tools 视觉 552B' },
    { text: 'New | 限时免费 XingChenAGI/Xing4.1-Preview 天翼 AI … 对话 Tools 285B' } // 重复卡片
  ];
  const got = fq.parseSiliconCards(cards);
  assert.deepStrictEqual(got.map((x) => x.model_id), ['XingChenAGI/Xing4.1-Preview', 'XingChenAGI/Xing4.0-29B']);
  assert.strictEqual(got[0].limited, true);
  assert.strictEqual(got[1].limited, false);
});

test('freequota：Poixe 价格表解析为 :free 调用 ID', () => {
  const rows = [
    { text: '模型名称 输入 缓存 输出 Level 0 Level 1 Level 2 Level 3 -' },
    { text: 'gpt-4o free $2.50 $1.25 $10.00 1.00x 0.80x 0.70x 0.50x' },
    { text: 'gpt-4 $30.00 - $60.00 1.00x 0.80x 0.70x 0.50x' },
    { text: 'gpt-4o free $2.50 $1.25 $10.00 1.00x 0.80x 0.70x 0.50x' }
  ];
  const got = fq.parsePoixeRows(rows);
  assert.deepStrictEqual(got.map((x) => x.model_id), ['gpt-4o:free']);
});

test('freequota：TokenHub 分类领取配置', () => {
  const c = fq.loadCatalog();
  const item = c.items.find((x) => x.vendor === 'tokenhub');
  assert.ok(item, 'tokenhub missing');
  assert.ok(Array.isArray(item.claim_categories) && item.claim_categories.includes('视觉模型'));
  assert.ok(item.claim_dialog);
  assert.ok(item.claim_counter);
});

test('freequota：TokenHub 全选标签解析', () => {
  assert.deepStrictEqual(fq.parseSelectAllLabel('全选（3/33）'), { selected: 3, total: 33 });
  assert.deepStrictEqual(fq.parseSelectAllLabel('全选(33/33)'), { selected: 33, total: 33 });
  assert.strictEqual(fq.parseSelectAllLabel('语言模型'), null);
});

test('freequota：OpenRouter API 提取免费模型（pricing 0 或 :free）', () => {
  const text = JSON.stringify({ data: [
    { id: 'vendor/free-model:free', pricing: { prompt: '0', completion: '0' } },
    { id: 'vendor/paid-model', pricing: { prompt: '0.000001', completion: '0.000002' } },
    { id: 'vendor/zero-priced', pricing: { prompt: '0', completion: '0' } },
    { id: 'vendor/free-model:free', pricing: { prompt: '0', completion: '0' } }
  ] });
  const got = fq.parseOpenrouterApi(text);
  assert.deepStrictEqual(got.map((x) => x.model_id).sort(), ['vendor/free-model:free', 'vendor/zero-priced']);
});

test('freequota：AIHubMix 文档提取 -free ID（去重小写，排除普通英文词）', () => {
  const text = 'GPT-5.5-free 可用 … model="gpt-5.5-free" … gpt-4o-free … kimi-for-coding-free … Classifier-Free Guidance … duty-free';
  const got = fq.parseAihubmixDoc(text);
  assert.deepStrictEqual(got.map((x) => x.model_id).sort(), ['gpt-4o-free', 'gpt-5.5-free', 'kimi-for-coding-free']);
});
