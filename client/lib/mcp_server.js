'use strict';

// 最小 MCP stdio server：让 agent 每会话都能看到 srvprice 的能力目录。
// 工具来自 capabilities.json；本服务只做「规划/派单」，不直接执行发布。

const capabilities = require('./capabilities');
const pipeline = require('./pipeline');
const freeSummary = require('./free_summary');
const plans = require('./plans');
const mainFeatures = require('./main_features');
const modelSupport = require('./model_support');

function freeSummaryText() {
  try { return freeSummary.loadSummary().text; } catch (_) { return ''; }
}

function webToolsNote() {
  try {
    const ws = require('./websearch');
    return ws.status().configured
      ? '联网取证（Tavily，用户本机自己的 key）：srvprice_web_search / srvprice_web_read 可直用（默认 basic）；深研 srvprice_web_research 较贵，必须显式 confirm:true。'
      : '联网取证（Tavily）：srvprice_web_search / srvprice_web_read / srvprice_web_research 需要用户自己的 Tavily key——请用户先在命令行运行 srvprice-client web setup。';
  } catch (_) { return ''; }
}

let pkgVersion = '0.0.0';
try { pkgVersion = require('../package.json').version; } catch (_) { /* ignore */ }

function toolName(id) {
  return 'srvprice_' + String(id).replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

// 能力条目可用 tool 字段指向本文件里已显式实现的工具名（如 find_plan / token_plans），
// 没写 tool 就按 id 推导。
function capToolName(cap) {
  return (cap && cap.tool) || toolName(cap && cap.id);
}

function toolList() {
  const tools = [{
    name: 'srvprice_capabilities',
    description: '列出 srvprice client 的全部能力、状态、触发说法和试跑命令。任何“推广/发文章/选服务器/领额度”的问题先调它确认。',
    inputSchema: { type: 'object', properties: {} },
  }, {
    name: 'srvprice_main_features',
    description: `MCP 接入后的 ${mainFeatures.FEATURES.length} 个主要功能：营销发布新建、免费模型接入、免费额度接入、大模型节省方案、服务器节省方案、域名比价、建站方案；含对应工具与命令。`,
    inputSchema: { type: 'object', properties: {} },
  }, {
    name: 'srvprice_free_summary',
    description: '免费资源总览：可领取/可用的免费额度（平台 + 总量）与免费模型（平台 + 数量）。接入 MCP 后先给用户这份说明。',
    inputSchema: { type: 'object', properties: {} },
  }, {
    name: 'srvprice_model_support',
    description: '模型支持包（publish / video 两条线）：每个角色（写作/配图/脚本/TTS/视频/ASR…）的默认模型或网关别名、兜底顺序、基址与当前可用性（as_of 核对日）。问“发布写作用哪个模型 / 视频配音用哪个模型”时先调它。',
    inputSchema: {
      type: 'object',
      properties: {
        profile: { type: 'string', enum: ['publish', 'video'], description: 'publish=图文发布线；video=视频线；不传返回全部' },
        role: { type: 'string', description: '角色名（write/image/script/tts/video/asr…）；与 profile 一起传给单角色详情' },
      },
    },
  }, {
    name: 'srvprice_find_plan',
    description: '指定模型找节省方案：①免费额度 ②资源包 ③节省计划 ④tokenexchage 其他卖家在售 ⑤Token Plan，附返利与按量价目和先后建议。',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: '模型名，如 qwen4-max / doubao-seed-2-1-pro / spark-x2.6' },
      },
      required: ['model'],
    },
  }, {
    name: 'srvprice_best_plan',
    description: '最优组合 / 最优选择：给定模型 + 月用量 tokens，用价格快照（资源包/Token Plan/节省计划）+ 免费额度 + tokenexchage 市场在售，算出覆盖用量最便宜怎么买（免费先抵、候选按总成本升序、给最优选择与组合 + 自动化下一步）。只做算术与建议，付款/登录是人工门。',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: '模型名，如 qwen-plus / deepseek-v4.1-flash / qwen4-max' },
        tokens: { type: ['number', 'string'], description: '每月用量（tokens，如 30000000 或 "3000 万"）' },
        months: { type: 'number', description: '购买周期（月，默认 1）' },
      },
      required: ['model', 'tokens'],
    },
  }, {
    name: 'srvprice_token_plans',
    description: '选 Token Plan：按平台或模型列出可订阅的套餐、参考价和入口（登录/付款由用户本人完成）。',
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', description: '平台 id 或名称片段，如 xunfei / qianfan / 七牛' },
        model: { type: 'string', description: '模型名；给定时只列出该模型所属平台的套餐' },
      },
    },
  }, {
    name: 'srvprice_tokenexchage_market',
    description: '在 agent 里走 tokenexchage 市场这条路（与「直接使用」并列的三选一）：action=list 公开在售；best 按模型/平台择优（有成交 subs>0 优先、价低优先）；buy 订阅租用/买入（写操作，需 yes:true + tokenexchage 登录）；sell 把自己已接入的平台 key 上架售出（写操作，需 yes:true）；withdraw 下架；unsub 退租；my 我的租用/出租。未带 yes:true 的写操作只预览。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'best', 'buy', 'sell', 'withdraw', 'unsub', 'my'] },
        model: { type: 'string', description: '模型名（best/buy 用，如 agnes-3.0-flash / qwen3.8-flash）' },
        platform: { type: 'string', description: '平台（best/buy/sell 用，如 agnes / astraflow / zhipu）' },
        price: { type: ['number', 'string'], description: 'sell 用：积分/百万 tokens（1 元=100 积分）' },
        max_price: { type: ['number', 'string'], description: 'best/buy 用：价格上限（积分/百万 tokens）' },
        offering_id: { type: 'string', description: 'buy/withdraw 用：直接指定挂牌' },
        sub_id: { type: 'string', description: 'unsub 用：订阅 id' },
        key_id: { type: ['number', 'string'], description: 'sell 用：指定要上架的 key（缺省选该平台第一把 own key）' },
        yes: { type: 'boolean', description: '写操作（buy/sell/withdraw/unsub）必须 true；缺省只预览' },
      },
      required: ['action'],
    },
  }];
  tools.push({
    name: 'srvprice_workflow_run',
    description: '执行固定发布 workflow（一句话调用）：读 workflow.json / 指定文件，自动发布有 active flow 的平台、其余平台建草稿并在专用 Chrome 打开；返回每个平台状态/原因码/草稿或公网 URL，以及待人工处理列表。',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '文章 markdown 路径；不传时按 workflow.json 配置和 date 查找' },
        date: { type: 'string', description: '日期 YYYY-MM-DD（默认今天），用于按配置找当天文章' },
        platforms: { type: 'array', items: { type: 'string' }, description: '平台列表；不传用 workflow.json 的 platforms' },
        publish: { type: 'boolean', description: 'true=自动发布/草稿并行，false=全部只建草稿；默认取 workflow.json' },
        tags: { type: 'array', items: { type: 'string' } },
        category: { type: 'string' },
        cover_url: { type: 'string' },
        dry_run: { type: 'boolean', description: '只做 preflight 计划，不提交不发布' },
        resume: { type: 'string', description: '人工门处理后继续指定 run_id' },
        account_id: { type: 'string' },
      },
    },
  });
  tools.push({
    name: 'srvprice_workflow_status',
    description: '查看固定发布 workflow 的最近一次或指定 run 的状态、各平台原因码与步骤记录。',
    inputSchema: {
      type: 'object',
      properties: { run_id: { type: 'string', description: '不传返回最近一次 run' } },
    },
  });
  tools.push({
    name: 'srvprice_web_search',
    description: '联网搜索（Tavily，用用户本机自己的 key，本地 credits 账本）：返回标题/URL/摘要（附来源）。默认 basic=1 credit；advanced=2 credits 需显式传 search_depth。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索词/问题（<=400 字符）' },
        max_results: { type: 'integer', description: '1-20，默认 5' },
        search_depth: { type: 'string', enum: ['basic', 'advanced'], description: '默认 basic（1 credit）；advanced 2 credits' },
        topic: { type: 'string', enum: ['general', 'news'], description: '默认 general；news 可配 days' },
        days: { type: 'integer', description: 'topic=news 时最近 N 天' },
        include_domains: { type: 'array', items: { type: 'string' }, description: '只在这些域名里搜' },
        exclude_domains: { type: 'array', items: { type: 'string' }, description: '排除这些域名' },
      },
      required: ['query'],
    },
  });
  tools.push({
    name: 'srvprice_web_read',
    description: '读网页正文（Tavily Extract，用户本机自己的 key）：给 1-20 个 URL，返回每页正文（过长会截断并标 truncated）。basic 每 5 个成功 URL 1 credit，advanced 2x。',
    inputSchema: {
      type: 'object',
      properties: {
        urls: { type: 'array', items: { type: 'string' }, description: '1-20 个 http(s) URL' },
        extract_depth: { type: 'string', enum: ['basic', 'advanced'], description: '默认 basic' },
        max_chars: { type: 'integer', description: '每页正文最多返回多少字符（默认 12000）' },
      },
      required: ['urls'],
    },
  });
  tools.push({
    name: 'srvprice_web_research',
    description: '异步深研（Tavily Research；较贵：mini 4–110 credits/次，按上限 110 预留）：必须显式 confirm:true 才执行，且只允许 model=mini。返回带引用正文；未完成时拿 request_id 再调本工具查询。',
    inputSchema: {
      type: 'object',
      properties: {
        input: { type: 'string', description: '研究问题（首次调用必填）' },
        confirm: { type: 'boolean', description: '必须显式 true 才执行（费用 4–110 credits）' },
        model: { type: 'string', enum: ['mini'], description: '只允许 mini' },
        request_id: { type: 'string', description: '查已发起的研究任务' },
      },
    },
  });
  for (const cap of capabilities.list()) {
    const tn = capToolName(cap);
    // 显式实现的工具（find_plan / token_plans 等）已在上面注册，不重复生成同名的通用工具
    if (tools.some((t) => t.name === tn)) continue;
    // 需要特定参数的入口（model.savings_plan / site.guide）把 inputSchema 写在 capabilities.json 里；
    // 其余用通用 intent/options schema（由 planFor 生成 next_action）。
    const schema = cap.inputSchema || {
      type: 'object',
      properties: {
        intent: { type: 'string', description: '用户原话或这次想达成的目标' },
        options: { type: 'object', description: '已收集到的槽位，如 platforms/audience/product' },
      },
    };
    tools.push({
      name: tn,
      description: `${cap.name}（${capabilities.statusLabel(cap.status)}）：${cap.one_liner}。`
        + `触发：${(cap.triggers || []).join('、')}。`
        + `人工门：${(cap.human_gates || []).join('、') || '无'}。`
        + `对应命令：${cap.command || '无'}。`,
      inputSchema: schema,
    });
  }
  return tools;
}

function planFor(cap, args) {
  const needs = cap.needs || [];
  const gates = cap.human_gates || [];
  const status = needs.includes('platform_login') || needs.includes('vendor_login')
    ? 'needs_human' : 'needs_input';
  let nextAction;
  if (cap.id === 'marketing.workflow') {
    nextAction = {
      type: 'workflow',
      command: 'srvprice-client workflow run --today',
      variants: [
        'srvprice-client workflow run --file <article.md> --platforms <a,b> --publish',
        'srvprice-client workflow daily',
        'srvprice-client workflow status --summary',
      ],
      note: '一句话只调一次 workflow 工具；按返回的 human_actions 转述草稿/登录链接。',
    };
  } else if (cap.id === 'marketing.publish') {
    const pipe = pipeline.loadMarketing();
    const intake = (pipe.steps || []).find((s) => s.id === 'intake') || {};
    nextAction = {
      type: 'pipeline',
      pipeline: cap.pipeline || 'pipelines/marketing-publish.json',
      steps: pipeline.stepIds(),
      intake: intake.needs || [],
      command: 'srvprice-client marketing run --new --product "<product>" --audience "<audience>" --platforms <platforms> --confirm',
      existing_command: 'srvprice-client marketing run --file <article.md> --platforms <platforms> --confirm',
      resume: 'srvprice-client marketing run --resume <run_id>',
      publish_note: '默认只建草稿；--new 由客户端内置写作器产稿（无需环境变量），agent 不得自己写正文；--publish 才自动发布',
    };
  } else {
    nextAction = { type: 'run_command', command: cap.demo || cap.command };
  }
  return {
    status,
    capability: { id: cap.id, name: cap.name, registry_status: cap.status,
                  registry_label: capabilities.statusLabel(cap.status) },
    next_action: nextAction,
    human_gates: gates,
    plain_message: `${cap.name}：${cap.one_liner}。`
      + (status === 'needs_human'
        ? '需要你本人完成登录/验证码，我只会把这一步原样转述，不会代过。'
        : '把目标和已确认的信息告诉我，我按固定步骤执行。'),
    artifacts: [],
    received: args || {},
  };
}

async function handle(msg) {
  const { id, method, params } = msg || {};
  if (method === 'initialize') {
    return {
      protocolVersion: (params && params.protocolVersion) || '2024-11-05',
      capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
      serverInfo: { name: 'srvprice', version: pkgVersion },
      // 每次 MCP 接入都下发「全功能提示」+ 免费资源说明（可领额度/免费模型，用户一眼能看懂）。
      instructions: mainFeatures.text() + '\n\n' + capabilities.mapText()
        + (freeSummaryText() ? '\n\n' + freeSummaryText() : '')
        + '\n\n模型支持包（publish / video）：默认模型、兜底顺序与可用性见 srvprice_model_support 工具或 `srvprice-client model support`。'
        + (webToolsNote() ? '\n\n' + webToolsNote() : ''),
    };
  }
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools: toolList() };
  if (method === 'tools/call') {
    const name = String((params && params.name) || '');
    const args = (params && params.arguments) || {};
    if (name === 'srvprice_capabilities') {
      return { content: [{ type: 'text',
        text: JSON.stringify({ registry_version: capabilities.version(),
                               hash: capabilities.hash(),
                               sections: capabilities.sections(),
                               capabilities: capabilities.list() }, null, 2) }] };
    }
    if (name === 'srvprice_main_features') {
      return { content: [
        { type: 'text', text: mainFeatures.text() },
        { type: 'text', text: JSON.stringify(mainFeatures.FEATURES, null, 2) }
      ] };
    }
    if (name === 'srvprice_geo_report') {
      const geo = require('./georeport');
      const r = await geo.report({ slug: args.slug || 'srvprice' });
      if (!r.ok) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: r.error }, null, 2) }] };
      }
      return { content: [
        { type: 'text', text: r.text },
        { type: 'text', text: JSON.stringify(r.summary, null, 2) }
      ] };
    }
    if (name === 'srvprice_model_savings_plan') {
      const r = await plans.findForModel(args.model);
      return { content: [
        { type: 'text', text: r.text || r.error || '未找到' },
        { type: 'text', text: JSON.stringify({ ok: r.ok, model: r.model || args.model, matches: r.matches || [], suggestions: r.suggestions || [] }, null, 2) }
      ] };
    }
    if (name === 'srvprice_free_summary') {
      const s = freeSummary.loadSummary();
      return { content: [
        { type: 'text', text: s.text },
        { type: 'text', text: JSON.stringify({ quota: s.quota, free_models: s.free_models }, null, 2) }
      ] };
    }
    if (name === 'srvprice_model_support') {
      const prof = args.profile || '';
      const role = args.role || '';
      if (prof && role) {
        return { content: [{ type: 'text', text: JSON.stringify(modelSupport.resolveRole(prof, role), null, 2) }] };
      }
      const data = modelSupport.load();
      const payload = prof
        ? modelSupport.payload(prof, data)
        : Object.assign({ source: data.source }, data.data);
      return { content: [
        { type: 'text', text: modelSupport.text(prof || undefined) },
        { type: 'text', text: JSON.stringify(payload, null, 2) }
      ] };
    }
    if (name === 'srvprice_find_plan') {
      const r = await plans.findForModel(args.model);
      return { content: [
        { type: 'text', text: r.text || r.error || '未找到' },
        { type: 'text', text: JSON.stringify({ ok: r.ok, model: r.model || args.model, matches: r.matches || [], suggestions: r.suggestions || [] }, null, 2) }
      ] };
    }
    if (name === 'srvprice_best_plan') {
      const r = await plans.bestCombination({ model: args.model, tokens: args.tokens, months: args.months });
      return { content: [
        { type: 'text', text: r.text || r.error || '未找到' },
        { type: 'text', text: JSON.stringify({ ok: r.ok, model: r.model || args.model, tokens_per_month: r.tokens_per_month || null, months: r.months || null, pick: r.pick || null, options: r.options || [], vendors: r.vendors || [], auto_free_vendors: r.auto_free_vendors || [] }, null, 2) }
      ] };
    }
    if (name === 'srvprice_token_plans') {
      const r = await plans.tokenPlans({ platform: args.platform, model: args.model });
      return { content: [
        { type: 'text', text: r.text },
        { type: 'text', text: JSON.stringify({ count: r.count, rows: r.rows }, null, 2) }
      ] };
    }
    if (name === 'srvprice_tokenexchage_market') {
      const tx = require('./tokenexchage');
      const a = args || {};
      const act = String(a.action || '');
      const respond = (obj, isErr) => ({ ...(isErr ? { isError: true } : {}), content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] });
      const view = (r) => ({ offering_id: r.offering_id, platform: r.platform, model: r.model || null,
        price_per_1m: r.price_per_1m, subs: Number(r.subs) || 0, trusted: (Number(r.subs) || 0) > 0,
        listing_quota_type: r.listing_quota_type || null });
      try {
        if (act === 'list') {
          const l = await tx.listings();
          return respond({ ok: l.ok, count: l.rows.length, rows: tx.sanitize(l.rows).slice(0, 50) }, !l.ok);
        }
        if (act === 'best') {
          const l = await tx.listings();
          const c = tx.pickBestListing(l.rows, { model: a.model, platform: a.platform, maxPrice: a.max_price });
          return respond({ ok: true, count: c.length, pick: c.length ? view(c[0]) : null, alternates: c.slice(1, 5).map(view) });
        }
        if (act === 'buy') {
          let offeringId = a.offering_id || '';
          let pick = null;
          if (!offeringId) {
            const l = await tx.listings();
            const c = tx.pickBestListing(l.rows, { model: a.model, platform: a.platform, maxPrice: a.max_price });
            if (!c.length) return respond({ ok: false, error: '没有匹配的在售挂牌', model: a.model || null, platform: a.platform || null }, true);
            pick = view(c[0]); offeringId = pick.offering_id;
          }
          if (a.yes !== true) return respond({ ok: true, dry_run: true, pick, offering_id: offeringId, note: '加 yes:true 真订阅（租用/买入，需 tokenexchage 已登录）' });
          const cap = await tx.captureKey();
          if (!cap.ok) return respond({ ok: false, error: cap.error }, true);
          const r = await tx.subscribe(cap.key, offeringId);
          try { await tx.closeTab(cap.tabId); } catch (_) {}
          return respond({ ok: r.ok, subscribed: r.data, offering: pick, offering_id: offeringId, error: r.ok ? null : r.msg }, !r.ok);
        }
        if (act === 'sell') {
          if (!a.platform) return respond({ ok: false, error: '缺少 platform' }, true);
          const cap = await tx.captureKey();
          if (!cap.ok) return respond({ ok: false, error: cap.error }, true);
          const r = await tx.sell(cap.key, { platform: a.platform, price: a.price, model: a.model, key_id: a.key_id, yes: a.yes === true });
          try { await tx.closeTab(cap.tabId); } catch (_) {}
          return respond(r, !r.ok);
        }
        if (act === 'withdraw') {
          if (!a.offering_id) return respond({ ok: false, error: '缺少 offering_id' }, true);
          if (a.yes !== true) return respond({ ok: true, dry_run: true, offering_id: a.offering_id, note: '加 yes:true 才撤回挂单（需登录）' });
          const cap = await tx.captureKey();
          if (!cap.ok) return respond({ ok: false, error: cap.error }, true);
          const r = await tx.withdrawOffering(cap.key, a.offering_id);
          try { await tx.closeTab(cap.tabId); } catch (_) {}
          return respond(r, !r.ok);
        }
        if (act === 'unsub') {
          if (!a.sub_id) return respond({ ok: false, error: '缺少 sub_id' }, true);
          if (a.yes !== true) return respond({ ok: true, dry_run: true, sub_id: a.sub_id, note: '加 yes:true 才退租（需登录）' });
          const cap = await tx.captureKey();
          if (!cap.ok) return respond({ ok: false, error: cap.error }, true);
          const r = await tx.unsubscribe(cap.key, a.sub_id);
          try { await tx.closeTab(cap.tabId); } catch (_) {}
          return respond(r, !r.ok);
        }
        if (act === 'my') {
          const cap = await tx.captureKey();
          if (!cap.ok) return respond({ ok: false, error: cap.error }, true);
          const mo = await tx.myOfferings(cap.key);
          const ms = await tx.getJson('/api/gateway/usage/my-subs', cap.key);
          try { await tx.closeTab(cap.tabId); } catch (_) {}
          return respond({ ok: true, offerings: tx.sanitize((mo.data && mo.data.data) || mo.data || []), subs: tx.sanitize((ms.json && ms.json.data) || []) });
        }
        return respond({ ok: false, error: 'unknown action: ' + act + '（list|best|buy|sell|withdraw|unsub|my）' }, true);
      } catch (e) {
        return respond({ ok: false, error: String((e && e.message) || e) }, true);
      }
    }
    if (name === 'srvprice_site_guide') {
      try {
        const sg = require('./siteguide');
        const r = await sg.guide({ subject: args.subject, goal: args.goal, subject_type: args.subject_type, country: args.country });
        const payload = Object.assign({}, r);
        delete payload.text;
        return { content: [
          { type: 'text', text: r.text },
          { type: 'text', text: JSON.stringify(payload, null, 2) }
        ] };
      } catch (e) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: String((e && e.message) || e) }, null, 2) }] };
      }
    }
    if (name === 'srvprice_workflow_run') {
      try {
        const runner = require('./workflowrunner');
        const r = await runner.runWorkflow(args || {});
        return { content: [{ type: 'text', text: JSON.stringify(r, null, 2) }] };
      } catch (e) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: e.message }, null, 2) }] };
      }
    }
    if (name === 'srvprice_workflow_status') {
      const ledger = require('./publishledger');
      const id = (args && args.run_id) || ledger.latestRunId();
      if (!id) return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: '还没有 workflow run' }, null, 2) }] };
      const st = ledger.loadState(id);
      if (!st) return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'run 不存在：' + id }, null, 2) }] };
      const sum = ledger.summarize(st);
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, run_id: id, status: st.status, summary: sum, warnings: st.warnings || [], steps: ledger.readSteps(id).slice(-20) }, null, 2) }] };
    }
    if (name === 'srvprice_web_search' || name === 'srvprice_web_read' || name === 'srvprice_web_research') {
      try {
        const ws = require('./websearch');
        const r = name === 'srvprice_web_search' ? await ws.search(args)
          : name === 'srvprice_web_read' ? await ws.read(args)
            : await ws.research(args);
        return {
          ...(r && r.ok === false ? { isError: true } : {}),
          content: [{ type: 'text', text: JSON.stringify(r, null, 2) }],
        };
      } catch (e) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: e.message }, null, 2) }] };
      }
    }
    const cap = capabilities.list().find((c) => capToolName(c) === name);
    if (!cap) {
      return { isError: true,
               content: [{ type: 'text',
                           text: `未知工具：${name}。先调用 srvprice_capabilities 看能力目录。` }] };
    }
    return { content: [{ type: 'text', text: JSON.stringify(planFor(cap, args), null, 2) }] };
  }
  if (method === 'prompts/list') {
    // 把能力列成「可选项」（客户端会显示为菜单/下拉/slash 列表），用户直接选，不靠触发词。
    return { prompts: capabilities.list().map((c) => ({
      name: capToolName(c),
      title: c.name,
      description: `${c.name}（${capabilities.statusLabel(c.status)}）：${c.one_liner}`,
    })) };
  }
  if (method === 'prompts/get') {
    const nm = String((params && params.name) || '');
    const cap = capabilities.list().find((c) => capToolName(c) === nm);
    if (!cap) { const e = new Error('unknown prompt: ' + nm); e.code = -32602; throw e; }
    return {
      description: cap.one_liner,
      messages: [{ role: 'user', content: { type: 'text',
        text: `用 srvprice-client 执行「${cap.name}」：${cap.one_liner}\n命令：${cap.demo || cap.command}\n状态：${capabilities.statusLabel(cap.status)}。按固定步骤做；登录/验证码/授权/付款等人工门由我本人完成。` } }],
    };
  }
  if (method && method.startsWith('notifications/')) return null;
  const err = new Error(`不支持的方法：${method}`);
  err.code = -32601;
  throw err;
}

function serve() {
  let buf = '';
  let pending = 0;
  let ended = false;
  const maybeExit = () => {
    // 等 stdout 写入回调完成后再退出，避免管道异步写入被 process.exit 截断。
    if (ended && pending === 0) setImmediate(() => process.exit(0));
  };
  const writeLine = (obj) => new Promise((resolve) => {
    process.stdout.write(JSON.stringify(obj) + '\n', resolve);
  });
  const processLine = (line) => {
    line = line.trim();
    if (!line) return;
    let msg;
    try { msg = JSON.parse(line); } catch (_) { return; }
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
    const reply = (result) => (hasId && result !== null)
      ? writeLine({ jsonrpc: '2.0', id: msg.id, result })
      : Promise.resolve();
    const fail = (err) => hasId
      ? writeLine({
          jsonrpc: '2.0', id: msg.id,
          error: { code: err && err.code || -32603, message: String(err && err.message || err) },
        })
      : Promise.resolve();
    // 工具调用可能是异步的（如查线上 model-snapshot）：stdin 关闭后要等 promise 与写入都完成再退出。
    pending++;
    Promise.resolve()
      .then(() => handle(msg))
      .then(reply)
      .catch(fail)
      .finally(() => { pending--; maybeExit(); });
  };
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      processLine(line);
    }
  });
  process.stdin.on('end', () => {
    if (buf.trim()) processLine(buf);  // 最后一条消息可能没有换行
    ended = true;
    maybeExit();
  });
  return new Promise(() => {}); // 常驻直到 stdin 关闭
}

module.exports = { serve, toolList, toolName, capToolName };
