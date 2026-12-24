'use strict';

// MCP 接入后用户主要使用的 7 个功能（用户视角的菜单）。
// 每个功能映射到实际 MCP 工具与 CLI 命令，避免用户/agent 在工具堆里迷路。
const FEATURES = [
  {
    no: 1, id: 'marketing.publish', name: '营销发布新建',
    desc: '写推广稿/配图，发布到你自己的平台账号（默认草稿，回抓验证）；登录与发布由你本人确认。',
    tools: ['srvprice_marketing_publish'],
    cli: 'srvprice-client marketing run --new --product "<产品>" --audience "<人群>" --platforms <平台> --confirm'
  },
  {
    no: 2, id: 'model.free_models', name: '免费模型接入',
    desc: '盘点各平台免费模型清单（智谱/Agnes/OpenRouter/硅基/Poixe/AIHubmix 等），并接入聚合/上架。',
    tools: ['srvprice_model_free_models', 'srvprice_model_freequota_connect'],
    cli: 'srvprice-client free connect --all --dry-run   # 先看计划，再去掉 --dry-run 接入'
  },
  {
    no: 3, id: 'model.freequota', name: '免费额度接入',
    desc: '在厂商控制台领取免费额度（TokenHub/千帆/七牛/百炼等）→ 抓 key 入 vault → 上架 tokenexchage；额度用尽硬停。',
    tools: ['srvprice_model_freequota', 'srvprice_model_freequota_connect'],
    cli: 'srvprice-client quota claim --vendor <vendor>   # 或 quota summary 先看可领多少'
  },
  {
    no: 4, id: 'model.savings_plan', name: '大模型节省方案',
    desc: '指定模型找省钱方案：①免费额度 ②资源包 ③节省计划 ④tokenexchage 其他卖家 ⑤Token Plan，附价格快照与建议；给月用量可算最优组合/最优选择（plan best）；三条路可选：直接使用（plan auto）/ 从 tokenexchage 择优使用（tokenexchage use）/ 在 tokenexchage 售出·买入（tokenexchage sell/use）。',
    tools: ['srvprice_find_plan', 'srvprice_best_plan', 'srvprice_tokenexchage_market', 'srvprice_model_savings_plan', 'srvprice_token_plans'],
    cli: 'srvprice-client plan find --model <model>   # 或 plan best / plan auto --yes / tokenexchage use|sell / plan token'
  },
  {
    no: 5, id: 'server.compare', name: '服务器节省方案',
    desc: '按配置与三年总成本比较云服务器，含新客优惠、续费价与套餐/节省建议；付款由你本人完成。',
    tools: ['srvprice_server_compare', 'srvprice_server_purchase'],
    cli: 'srvprice-client prices --json   # 或 purchase list / compare <domain>'
  },
  {
    no: 6, id: 'domain.compare', name: '域名比价',
    desc: '同一域名的首年、续费、转移价跨注册商比较，给出更省的选择与购买入口。',
    tools: ['srvprice_domain_compare'],
    cli: 'srvprice-client compare <domain> --json'
  },
  {
    no: 7, id: 'site.guide', name: '建站方案',
    desc: '按主体与用途给建站选型/收款渠道、模板建议（未实测如实标注）、上线前检查清单与建站流程；数据来自建小站公开接口。',
    tools: ['srvprice_site_guide'],
    cli: 'srvprice-client site guide --subject hk --goal store'
  }
];

// 名称以能力注册表为准，避免两处文案漂移（desc/cli 保留用户视角的定制）。
const capabilities = require('./capabilities');
for (const f of FEATURES) {
  const c = capabilities.get(f.id);
  if (c && c.name) f.name = c.name;
}

function text() {
  const lines = ['srvprice 已接入。你主要可以用这 7 个功能（想看细节调用 srvprice_main_features）：'];
  for (const f of FEATURES) {
    lines.push(`${f.no}. ${f.name}：${f.desc}`);
  }
  lines.push('提示：登录/验证码/实名/付款由你本人完成；agent 只做盘点、比价、草稿和操作引导。');
  return lines.join('\n');
}

module.exports = { FEATURES, text };
