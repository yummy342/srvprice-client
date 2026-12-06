#!/usr/bin/env node
'use strict';

// 生成 data/platform-capabilities.json：把 §3.4 五项 bridge 沉淀字段结构化。
// 来源：model-vendors（官方 key/plan/pricing）、free-quotas（claim 入口）、flows（key/邀请页）、
// 二转定性结论（宏观需求报告附录 A，仅定性，不含价格表/模型清单/端点）。

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));
const vendors = read('data/model-vendors.json').vendors;
const free = read('data/free-quotas.json').items;

const vendorMap = new Map(vendors.map((v) => [v.id, v]));
const freeMap = new Map();
for (const f of free) if (!freeMap.has(f.vendor)) freeMap.set(f.vendor, f);

function freeOf(key, fallback = 'none') {
  const f = freeMap.get(key);
  if (!f) return { status: fallback };
  const status = f.mode === 'unsupported' ? 'none' : (f.mode === 'research' ? 'unknown' : 'known');
  return {
    status,
    mode: f.mode,
    claim_url: f.claim_url || null,
    steps: f.notes || null,
    source: 'free-quotas'
  };
}

// 官方 16 家：对照 model-vendors + 补充
const OFFICIAL = [
  { id: 'ali', label: '阿里云百炼', mv: 'aliyun-bailian', freeKey: 'bailian', invite: { status: 'has', form: '阿里云大使', rewards: '现金返利', validity: '长期（以官网为准）', cashout: null } },
  { id: 'huoshan', label: '火山方舟', mv: 'volcengine-ark', freeKey: 'ark', invite: { status: 'has', form: '邀约活动', rewards: 'Agent/Coding Plan 邀约', validity: 'Agent 邀约至 2026-12-31；Coding 邀约已结束', cashout: null }, pricing: { url: 'https://www.volcengine.com/pricing?product=ark', tier: 'mid', source: 'public' } },
  { id: 'kimi', label: 'Kimi', mv: 'kimi', invite: { status: 'has', form: '会员额度（v0.3 确认）', rewards: '会员额度', validity: null, cashout: null }, pricing: { url: 'https://platform.kimi.com/docs/pricing/chat', tier: 'mid-high', source: 'public' } },
  { id: 'zhipu', label: '智谱 BigModel', mv: 'zhipu', freeKey: 'zhipu', invite: { status: 'has', form: '拼好模', rewards: '10% 基础 + 满 30 人额外 10%', validity: null, cashout: null } },
  { id: 'deepseek', label: 'DeepSeek', mv: 'deepseek', invite: { status: 'none' }, pricing: { url: 'https://api-docs.deepseek.com/quick_start/pricing', tier: 'low', source: 'public' } },
  { id: 'minimax', label: 'MiniMax', mv: 'minimax', invite: { status: 'has', form: 'Token Plan 好友邀请', rewards: '活动规则存在但已过有效期（需重核）', validity: '2026-07-31 已过', cashout: null }, pricing: { url: 'https://www.minimaxi.com/price', tier: 'mid-high', source: 'public' } },
  { id: 'stepfun', label: '阶跃星辰', mv: 'stepfun', invite: { status: 'has', form: '邀 1 人得 15 天', rewards: '体验时长', validity: '上限 90 天', cashout: null }, pricing: { url: 'https://platform.stepfun.com/docs/zh/pricing/details', tier: 'mid', source: 'public' } },
  { id: 'mimo', label: '小米 MiMo', freeKey: 'xiaomi', invite: { status: 'none', note: '仅 MiMo Desktop 邀请入口，无 API 返利' }, key: { status: 'known', page: 'https://mimo.mi.com/', steps: 'MiMo 开放平台控制台 → API Key（登录后创建）', source: 'public' }, plans: { status: 'known', url: 'https://platform.xiaomimimo.com/token-plan', steps: 'Token Plan：Pro / Max / Team（限时 UltraSpeed，以页面为准）', source: 'live' }, pricing: { url: 'https://mimo.mi.com/pricing', tier: 'low', source: 'public' } },
  { id: 'xunfei', label: '讯飞星辰 MaaS', freeKey: 'xunfei', invite: { status: 'has', form: '双向邀请赠卡', rewards: '双方赠卡', validity: null, cashout: null }, key: { status: 'known', page: 'https://console.xfyun.cn/', steps: '讯飞开放平台控制台 → API Key 管理', source: 'live' }, plans: { status: 'known', url: 'https://maas.xfyun.cn/tokenPlan/subscription', steps: 'Token Plan 团队版：标准 ¥200/席/月（20,000 Credits、200 万 TPM）、高级 ¥600、尊享 ¥2,000；31 天，购买即不退款；另有 Coding Plan 标签页' }, pricing: { url: 'https://maas.xfyun.cn/', tier: 'mid', source: 'public' } },
  { id: 'agnes', label: 'Agnes AI', freeKey: 'agnes', invite: { status: 'has', form: '团队成员邀请（共享账户，非返利）', rewards: '首次邀请成员后升级共享账户；无返利', validity: null, cashout: null, page: 'https://platform.agnes-ai.com/settings/account' }, key: { status: 'known', page: 'https://platform.agnes-ai.com/settings/apiKeys', steps: '设置 → API 密钥 → 创建', source: 'live' }, plans: { status: 'known', url: 'https://platform.agnes-ai.com/subscribe/codingPlan', steps: '订阅：Token Plan / Agent Plan；当前账户为 Token Plan · Starter', source: 'live' }, pricing: { url: 'https://platform.agnes-ai.com/', tier: 'low', source: 'public' } },
  { id: 'cohere', label: 'Cohere', freeKey: 'cohere', invite: { status: 'none' }, key: { status: 'known', page: 'https://dashboard.cohere.com/api-keys', steps: 'dashboard → API Keys（free trial key 自动提供）', source: 'live' }, plans: { status: 'none', steps: 'Free Account（限速）；申请 Production key 解除试用限制（表单审核），无订阅套餐' }, pricing: { url: 'https://cohere.com/pricing', tier: 'mid', source: 'public' } },
  { id: 'mistral', label: 'Mistral', mv: 'mistral', freeKey: 'mistral', invite: { status: 'none' }, plans: { status: 'known', url: 'https://admin.mistral.ai/subscription/upgrade/plans', steps: 'Free plan；升级付费计划在 admin.mistral.ai 订阅页' } },
  { id: 'claude', label: 'Anthropic Claude', freeKey: 'claude', invite: { status: 'none' }, key: { status: 'known', page: 'https://console.anthropic.com/settings/keys', steps: 'console.anthropic.com → Settings → Keys', source: 'public' }, plans: { status: 'none', steps: 'API 按量计费，无订阅套餐' }, pricing: { url: 'https://www.anthropic.com/pricing', tier: 'high', source: 'public' } },
  { id: 'openai', label: 'OpenAI', invite: { status: 'none' }, key: { status: 'known', page: 'https://platform.openai.com/api-keys', steps: 'platform.openai.com → API keys', source: 'public' }, plans: { status: 'none', steps: 'API 按量计费，无订阅套餐' }, pricing: { url: 'https://openai.com/api/pricing/', tier: 'high', source: 'public' } },
  // 以下两家在 model-vendors 中字段缺失，按公开信息补
  { id: 'baidu', label: '百度千帆', mv: 'qianfan', freeKey: 'qianfan', invite: { status: 'has', form: '千帆 Token Plan 个人版「邀请有礼」', rewards: '邀请人每单得 20 元代金券（好友首购实付≥20 元，上不封顶）；被邀请人 10 元代金券 + 首购 5 折', validity: '代金券约 90 天', cashout: null, page: 'https://cloud.baidu.com/product-s/qianfan_home/qianfan_invite' }, key: { status: 'known', page: 'https://console.bce.baidu.com/qianfan/overview', steps: '千帆控制台 → 应用接入/API Key（IAM）', source: 'public' }, plans: { status: 'known', url: 'https://console.bce.baidu.com/qianfan/resource/token-plan', steps: '订阅 → Token Plan 个人版/团队版；我的订阅/团队管理/配额管理/Token 福利包/兑换码', source: 'live' }, pricing: { url: 'https://cloud.baidu.com/product/qianfan.html', tier: 'mid', source: 'public' } },
  { id: 'hunyuan', label: '腾讯 TokenHub / 混元', mv: 'tencent-tokenhub', freeKey: 'tokenhub', invite: { status: 'none' }, pricing: { url: 'https://cloud.tencent.com/document/product/1823', tier: 'mid', source: 'public' } }
];

function officialEntry(o) {
  const mv = o.mv ? vendorMap.get(o.mv) : null;
  const key = o.key || (mv && mv.key_location
    ? { status: 'known', page: mv.key_page || null, steps: mv.key_location, source: 'model-vendors' }
    : { status: 'gap' });
  const plans = o.plans || (mv && mv.plan_steps
    ? { status: 'known', steps: mv.plan_steps, source: 'model-vendors' }
    : { status: 'unknown' });
  const pricing = o.pricing || (mv && mv.pricing_url
    ? { url: mv.pricing_url, tier: null, source: 'model-vendors' }
    : { url: null, tier: null, source: null });
  return {
    id: o.id,
    label: o.label,
    group: 'official',
    key,
    free: freeOf(o.freeKey || o.id),
    plans,
    invite: o.invite || { status: 'unknown' },
    pricing
  };
}

// 二转 20 家：定性结论来自报告附录 A（不含价格表/模型清单/端点）
const RELAY = [
  { id: 'novita', label: 'Novita AI', priority: 'priority', key: { status: 'known', page: 'https://novita.ai/settings/key-management', steps: 'Settings → Key Management（只显示一次，丢失需删除重建）', source: 'flow' }, free: 'gated', plans: { status: 'known', url: 'https://novita.ai/coding-plan', steps: 'Coding Plan：Lite 起 $19.9/月，按月可取消；Dedicated Endpoints 月付订阅' }, invite: { status: 'has', form: 'Affiliate Program（referral link）', rewards: '注册 affiliate 后获取推荐链接；比例以 affiliate dashboard 为准', validity: null, cashout: null, page: 'https://novita.ai/affiliate-new' }, pricing: { url: 'https://novita.ai/pricing', tier: 'mid-low' } },
  { id: 'silicon', label: '硅基流动', priority: 'priority', key: { status: 'known', page: 'https://cloud.siliconflow.cn/me/account/ak', steps: '控制台 → API 密钥 → 创建（支持短信/邮箱登录）', source: 'flow' }, plans: { status: 'none', steps: '无订阅套餐；模型分 Free/Pro 两档，按量计费' }, invite: { status: 'has', form: '推荐官计划（邀请链接/邀请码）', rewards: '被邀请人注册+实名后，邀请人得 ¥16 全平台代金券（无限累计）', validity: '活动至 2026-12-31', cashout: null, page: 'https://cloud.siliconflow.cn/me/campaigns/inviter' }, pricing: { url: 'https://cloud.siliconflow.cn/pricing', tier: 'low' } },
  { id: 'dmx', label: 'DMXAPI', priority: 'priority', freeEntry: { status: 'none', steps: '未见新用户免费额度；价格页仅个别能力/模型输出免费' }, key: { status: 'known', page: 'https://www.dmxapi.cn/keys', steps: '工作台 → API 令牌（侧栏「API 密钥」页创建；系统令牌在个人设置 → 更多选项）', source: 'live' }, plans: { status: 'none', steps: '无套餐（按量）；未见 Token Plan' }, invite: { status: 'none' }, pricing: { url: 'https://www.dmxapi.cn/rmb', tier: 'low' } },
  { id: 'aihubmix', label: 'AIHubmix', priority: 'priority', key: { status: 'known', page: 'https://console.aihubmix.com/token', steps: '控制台 → API Key 页（4 条记录 / Create API key）；默认工作区 key 页 /workspaces/default/keys', source: 'live' }, plans: { status: 'none', steps: '明确无订阅/会员计划，按量 + credits 预付' }, invite: { status: 'none' }, pricing: { url: 'https://aihubmix.com/pricing', tier: 'mid' } },
  { id: 'poixe', label: 'Poixe', priority: 'priority', key: { status: 'known', page: 'https://poixe.com/token', steps: '控制台获取 API 密钥（token 页；具体菜单未写）', source: 'flow' }, plans: { status: 'none', steps: '无订阅套餐；Level 0–3 折扣按累计充值升级；另有供应商资源池计划' }, invite: { status: 'has', form: '流量主计划（自定义邀请码/链接）', rewards: '返佣 2.5%（当前等级），好友充值礼包 $2.5；受邀 7 天内可手动绑定；认证流量主可提升权益', validity: '返佣期 6 个月（当前等级）', cashout: '支付宝 / USDT（TRC-20）', page: 'https://poixe.com/affiliate' }, pricing: { url: 'https://poixe.com/pricing', tier: 'mid' } },
  { id: 'qiniu', label: '七牛云 AI', priority: 'priority', key: { status: 'known', page: 'https://portal.qiniu.com/ai-inference/api-key', steps: '控制台 → AI 大模型推理 → API Key（订阅须用 Plan Key；也可微信小程序创建）', source: 'flow' }, plans: { status: 'known', url: 'https://portal.qiniu.com/ai-inference/subscription', steps: '企业订阅（月/季/年，连续包月/季/年）+ 个人入门 PersonalStartupV1 ¥79/月（原价 ¥99，约 4950 万积分/月）+ OPC 菁英 Agent 套餐；积分制、共享额度、每周刷新、周期清零、不支持降级' }, invite: { status: 'has', form: '有奖邀请 + 推荐官现金返佣', rewards: '邀请双方瓜分 1500 万 tokens；推荐官：商机 188 元京东卡、成交返佣 20%、每月上限 10 万元', validity: null, cashout: null, page: 'https://www.qiniu.com/ai/promotion/invite' }, pricing: { url: 'https://www.qiniu.com/ai/pricing', tier: 'mid' } },
  { id: 'astraflaw', label: 'ModelVerse（UCloud 星图）', priority: 'priority', key: { status: 'known', page: 'https://astraflow.ucloud.cn/modelverse/api-keys', steps: 'ModelVerse 控制台 → API Key 管理 → 创建/编辑（可设日/月额度、模型、IP 白名单）', source: 'flow' }, plans: { status: 'none', steps: '按量后付费；微调按小时、服务管理预付；无订阅套餐' }, invite: { status: 'none' }, pricing: { url: 'https://astraflow.ucloud.cn/', tier: 'mid' } },
  { id: 'api2d', label: 'API2D', priority: 'general', key: { status: 'known', page: null, steps: '控制台 → ForwardKey（转发密钥）', source: 'report-A' }, plans: { status: 'known', steps: '开发者计划' }, invite: { status: 'none' }, pricing: { url: 'https://api2d.com/', tier: 'high' } },
  { id: 'together', label: 'Together AI', priority: 'general', freeEntry: { status: 'none', steps: '公开资料显示无免费试用、最低 $5 预付；$25 签到额度已取消（未能登录核实）' }, key: { status: 'known', page: 'https://api.together.xyz/settings/api-keys', steps: '控制台 → API Keys', source: 'public' }, plans: { status: 'none' }, invite: { status: 'has', form: 'Affiliate Program（第三方实测）', rewards: '约 10% 首单佣金、$100 起提、PayPal；条款未官方核实', validity: null, cashout: 'PayPal' }, pricing: { url: 'https://www.together.ai/pricing', tier: 'mid-low' } },
  { id: 'uuapi', label: 'UUAPI', priority: 'general', freeEntry: { status: 'known', steps: '新用户加入社群领取测试额度（人工）', claim_url: 'https://uuapi.net/dashboard', source: 'live' }, key: { status: 'known', page: 'https://uuapi.net/keys', steps: '控制台 → API 密钥 → 创建密钥（OpenAI 格式 base 带 /v1；Anthropic 格式用根路径）', source: 'live' }, plans: { status: 'known', url: 'https://uuapi.net/purchase', steps: '「我的订阅」当前为空，订阅需联系管理员；充值/订阅页内嵌（普通等级 10 折计费，并发上限 7）' }, invite: { status: 'has', form: '邀请奖励（固定邀请码 + 注册链接）', rewards: '受邀用户充值后 10% 佣金；可划转余额或提现', validity: null, cashout: '最低提现 ¥100', page: 'https://uuapi.net/invite' }, pricing: { url: 'https://uuapi.net/model-plaza?embedded=1', tier: 'low' } },
  { id: 'laozhang', label: '老张 API', priority: 'general', free: 'none', key: { status: 'known', page: 'https://api.laozhang.ai', steps: '控制台 → 令牌管理创建 Key（余额查询需 System token）', source: 'public' }, plans: { status: 'none', steps: '预付余额、按量/按次计费，无月费' }, invite: { status: 'has', form: '邀请链接（控制台）', rewards: '金额未写', validity: null, cashout: null, page: 'https://api.laozhang.ai' }, pricing: { url: 'https://docs.laozhang.ai/pricing', tier: 'mid' } },
  { id: 'anpin', label: '安品', priority: 'general', freeEntry: { status: 'known', steps: '新用户进 QQ 群领取体验额度（人工）', claim_url: 'https://anpin.ai/dashboard', source: 'live' }, key: { status: 'known', page: 'https://anpin.ai/keys', steps: '控制台 → API 密钥 → 创建（登录后 /dashboard）', source: 'live' }, plans: { status: 'known', url: 'https://anpin.ai/subscriptions', steps: '「我的订阅」当前为空，订阅需联系管理员' }, invite: { status: 'has', form: '邀请返利', rewards: '被邀请用户每次充值返 10%，可转返利额度到账户余额', validity: null, cashout: null, page: 'https://anpin.ai/affiliate' }, pricing: { url: 'https://anpin.ai/custom/67cd1917b301bacc', tier: 'low' } },
  { id: 'dawcode', label: 'DawCode', priority: 'general', freeEntry: { status: 'none', steps: '无优惠券/赠送额度（我的优惠券为空）' }, key: { status: 'known', page: 'https://dawcode.com/keys', steps: '控制台 → API 密钥 → 创建（已有 cccode 示例）', source: 'live' }, plans: { status: 'known', steps: '月度订阅 5 档 + 周限标准版（月付、额度每日/每周重置、不结转）' }, invite: { status: 'has', form: '推荐计划（邀请链接/邀请码）', rewards: '好友前 100 笔付费充值的 5% 归你；需好友 30 天内使用付费额度；仅在线充值计入（兑换码不算）', validity: '好友充值后 30 天内使用', cashout: '人民币提现', page: 'https://dawcode.com/referrals' }, pricing: { url: 'https://dawcode.com/api/pricing', tier: 'high' } },
  { id: 'neko', label: 'Neko', priority: 'general', freeEntry: { status: 'none', steps: '无免费额度；新用户 Mini 为付费试用（$14.90/3 天）' }, key: { status: 'known', page: 'https://nekoapi.ai/dashboard', steps: '控制台 → 令牌管理', source: 'live' }, plans: { status: 'known', url: 'https://nekoapi.ai/dashboard/plans', steps: '按量付费；新用户 Mini $14.90/3 天（每日 $10 配额、总价值 $30、限购 1 份）+ 订阅套餐' }, invite: { status: 'has', form: '邀请奖励（邀请码/链接）', rewards: '好友每次充值返 5%；满 10 位付费好友升至 8%，满 20 位升至 10%', validity: null, cashout: '提现申请页', page: 'https://nekoapi.ai/dashboard/affiliate' }, pricing: { url: 'https://nekoapi.ai/pricing', tier: 'mid' } },
  { id: 'zhihui', label: '智惠', priority: 'general', freeEntry: { status: 'known', steps: '新用户入 TG 群领取试用额度（人工）', claim_url: 'https://api.api2cn.com/dashboard', source: 'live' }, key: { status: 'known', page: 'https://api.api2cn.com/dashboard', steps: '仪表盘 → API 密钥 → 创建（选择分组，保存）', source: 'live' }, plans: { status: 'none', steps: '按量充值，未见订阅套餐' }, invite: { status: 'has', form: '邀请返利（邀请码/链接）', rewards: '被邀请用户每次充值返 3%，可转返利额度到余额', validity: null, cashout: null, page: 'https://api.api2cn.com/affiliate' }, pricing: { url: 'https://api.api2cn.com/model-plaza?embedded=1', tier: 'low' } },
  { id: 'shensuan', label: '深算', priority: 'general', freeEntry: { status: 'known', steps: '每日签到领取额度奖励', claim_url: 'https://api.yuanshancrm.asia/console', source: 'live' }, key: { status: 'known', page: 'https://api.yuanshancrm.asia/console', steps: '控制台 → 令牌管理', source: 'live' }, plans: { status: 'none', steps: '按量充值，未见订阅套餐' }, invite: { status: 'has', form: '邀请与奖励（链接/海报）', rewards: '好友充值返 10%；认证代理提升至 12%，含专属提现通道', validity: null, cashout: '认证代理专属提现通道', page: 'https://api.yuanshancrm.asia/console/agent' }, pricing: { url: 'https://api.yuanshancrm.asia/pricing', tier: 'low' } },
  { id: 'julang', label: '聚浪', priority: 'pending', freeEntry: { status: 'none', steps: '充值无赠送（赠送 $0）；未见免费额度' }, key: { status: 'known', page: 'https://julangai.com/admin', steps: '后台 → API 获取（令牌）', source: 'live' }, plans: { status: 'none', steps: '随用随充（1¥=1$），无订阅套餐' }, invite: { status: 'link-only', form: '邀请链接（无奖励细则）', page: 'https://julangai.com/admin' }, pricing: { url: 'https://julangai.com/pricing', tier: 'high' } },
  { id: 'deepinfra', label: 'DeepInfra', priority: 'pending', free: 'none', key: { status: 'known', page: 'https://deepinfra.com/dash/keys', steps: 'Dashboard → Keys', source: 'live' }, plans: { status: 'none', steps: '按量付费（Billing 页），未见订阅套餐' }, invite: { status: 'none' }, pricing: { url: 'https://deepinfra.com/pricing', tier: 'low' } },
  { id: 'mxapi', label: 'MXAPI', priority: 'low', key: { status: 'known', page: 'https://open.mxapi.org/merchant/api-keys', steps: '商户中心 → API 密钥 → 创建新密钥（可设额度/过期）', source: 'live' }, freeEntry: { status: 'known', steps: '注册即送 60 积分（绘画/视频/音乐）', claim_url: 'https://open.mxapi.org/merchant/login', source: 'public' }, plans: { status: 'none', steps: '积分制/按次，未见订阅套餐' }, invite: { status: 'none' }, pricing: { url: 'https://open.mxapi.org/', tier: 'low' } },
  { id: 'openrouter', label: 'OpenRouter', priority: 'general', key: { status: 'known', page: 'https://openrouter.ai/settings/keys', steps: 'Settings → Keys → Create API Key', source: 'model-vendors' }, plans: { status: 'none', steps: '按量付费 + Credits（可加密货币/卡充值），无订阅套餐' }, invite: { status: 'none' }, pricing: { url: 'https://openrouter.ai/models', tier: 'mid' } }
];

function relayEntry(r) {
  const freeKey = r.id === 'astraflaw' ? 'modelverse' : r.id;
  let freeEntry = r.freeEntry || freeOf(freeKey, 'unknown');
  if (r.free === 'gated') {
    freeEntry = { status: 'gated', mode: 'research', claim_url: freeEntry.claim_url || null, steps: '需绑卡领 $1 Voucher（见 catalog 说明）', source: 'free-quotas' };
  } else if (r.free === 'unknown') {
    freeEntry = { status: 'unknown' };
  } else if (r.free === 'none') {
    freeEntry = { status: 'none' };
  }
  return {
    id: r.id,
    label: r.label,
    group: 'relay',
    priority: r.priority,
    key: r.key || { status: 'gap' },
    free: freeEntry,
    plans: r.plans || { status: 'unknown' },
    invite: r.invite || { status: 'unknown' },
    pricing: r.pricing || { url: null, tier: null }
  };
}

const platforms = [
  ...OFFICIAL.map(officialEntry),
  ...RELAY.map(relayEntry)
];

// 合并平台 CLI 集成清单（data/platform-clis.json）
const cliDoc = readJsonIf('data/platform-clis.json', { platforms: [] });
const cliMap = new Map((cliDoc.platforms || []).map((x) => [x.id, x.cli]));
const cliAlias = { baidu: 'qianfan' };
for (const p of platforms) {
  p.cli = cliMap.get(cliAlias[p.id] || p.id) || { status: 'unknown' };
}

function readJsonIf(rel, fallback) {
  try { return read(rel); } catch (_) { return fallback; }
}

const doc = {
  version: 1,
  updated_at: new Date().toISOString().slice(0, 10),
  note: '§3.4 五项 bridge 沉淀字段：key 位置 / 免费额度入口 / Token Plan·套餐 / 邀请机制 / 价格口径。价格只存官方页链接与高/中/低定性，不内置价格表；二转数据仅用报告附录 A 的定性结论。',
  fields: ['key', 'free', 'plans', 'invite', 'pricing', 'cli'],
  platforms
};

const out = path.join(ROOT, 'data', 'platform-capabilities.json');
fs.writeFileSync(out, JSON.stringify(doc, null, 2) + '\n');

const counts = (field) => platforms.reduce((a, p) => {
  const s = (p[field] && p[field].status) || 'unknown';
  a[s] = (a[s] || 0) + 1;
  return a;
}, {});
console.log(JSON.stringify({ out, total: platforms.length, key: counts('key'), free: counts('free'), plans: counts('plans'), invite: counts('invite') }, null, 1));
