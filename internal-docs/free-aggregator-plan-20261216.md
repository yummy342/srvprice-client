# 免费资源聚合（大 client）· 差距分析与落地实施方案

- 日期：2026-12-16
- 依据：`report (4).md`（一个大 client 聚合用户自己的免费资源；该文件及 review 稿在 zhao 本机 Downloads，不在本仓库）
- 基线：`C:\project\_gh\srvprice-client\client`（srvprice-client 0.2.16，工作区干净，git HEAD d6ab0c7）
- 状态：已部分实施（最小目录 + CLI + lib，见 internal-docs/free-aggregator-plan-v2-20261216.md）

---

## 0. 一句话结论

现有 client 已经有「**找免费资源 + 去控制台领取 + 抓 key 进 vault + 静态省钱方案**」这些**旁路能力**，但报告要的「**用户自己的 agent 通过本机一个 OpenAI 兼容入口，自动选源、限流退避、记账、过期降权**」这条**主路目前一行代码都没有**。差距最大的是 4 块：**① 结构化分类目录（含 1–5 类与允许做什么）② 本机 OpenAI 兼容 gateway + API 适配器 ③ 选源/路由状态机 ④ 三本账**。现有 `freequota.js` 那套 bridge 点击领取，按报告口径要重分类为「本人确认类」，且 `freeconnect.js` 的「上架 tokenexchage」与「本机自用聚合」定位冲突，需要剥离。

---

## 1. 现有资产盘点（按模块）

| 模块 | 现在做什么 | 对应报告哪块 | 评价 |
|---|---|---|---|
| `data/free-quotas.json`（23 条） | 免费模型/领取页目录：`mode = inspect\|claim\|free_models\|research\|unsupported`，含 `claim_url`、`parser`、`static_models` 等 | 「资源总表」的雏形 | ✅ 有 19 家轨迹，但**没有 category 1–5、没有 channel(api/cli/mcp/bridge/notice)、没有 allowed 自动化边界、没有重置/到期结构化字段** |
| `data/free-key-pages.json` | 免费平台 → 取 key 页 + vault 名 + env + tokenexchage platform | 「bridge 弹页建 key」 | ✅ 可用；❌ 缺 openrouter/cloudflare/tavily/kilo 等 |
| `lib/freequota.js`（518 行） | 通过本地桥+扩展打开领取页，`runItem` 支持 inspect/claim/free_models，解析器 siliconflow/poixe/aihubmix/openrouter | 「bridge 弹页」+「免费模型盘点」 | ✅ 是现有最成熟的一块；⚠️ **claim 自动点「领取/全选」属于报告里的第 4 类网页积分做法**，按报告红线应收敛为「本人点确认」 |
| `lib/freeconnect.js`（182 行） | 抓免费 key → 写本地 srv-vault → **上架 tokenexchage（自用/可买卖）** | 「接入」 | ⚠️ **定位冲突**：报告的大 client 是用户本机自用聚合、不上架；「上架市场」是另一条产品线（B 线），应拆开 |
| `lib/free_summary.js`（152 行） | MCP 工具 `srvprice_free_summary` 的文本生成；`QUOTA_META` **硬编码** 9 家的总量数字；读 appDir canonical 回退 data 目录 | 「资源总览」 | ✅ 已有 MCP 曝光；❌ 数字硬编码在代码里，不是数据驱动，且只有 token 口径，没有「量级/重置/到期/人工门/类别」 |
| `lib/quota.js`（101 行） | 余额/额度查询适配器：openrouter / deepseek / kimi / kimi-intl 4 家（curl 调厂商余额 API） | 「官方能查余额就读官方」 | ✅ 骨架对；❌ 只 4 家、全是余额型，没有窗口型计数 |
| `lib/plans.js`（378 行） | `findForModel` / `tokenPlans`：按模型列「免费额度/资源包/节省计划/市场/TokenPlan」的**说明文本**；读线上 model-snapshot + 本地 savings-snapshot + tokenexchage listings | 「选型表/路由建议」的**静态**部分 | ✅ 可复用作「告诉用户去哪买/去哪领」；❌ 不是运行时路由，不做调用 |
| `lib/models.js`（194 行） | 大模型厂商目录（`data/model-vendors.json`）；`resolveConfig` 处理百炼 workspace/方舟 key 类型；`verifyKey`；vault 写入 | 「API 直调」的**前置元数据** | ✅ 有 base_url/参数差异表；❌ **没有实际 chat 调用入口**（grep 全仓只有 marketing_llm 在写稿时调 /chat/completions） |
| `flows/model.*.key.json`（9 个） | 打开各家 key 页的流程（silicon/qiniu/dashscope/poixe/aihubmix/modelverse/novita/dmx/volcengine），带 `login_wall` 登录门 | 「bridge 弹页」建 key | ✅ 模板齐；❌ 缺 openrouter / cloudflare / tavily / kilo（第一期 8 家里 4 家没有） |
| `lib/mcp_server.js`（264 行） | stdio MCP：能力目录、7 大功能、`srvprice_free_summary`、`srvprice_find_plan`、`srvprice_token_plans` + 能力注册表派生的工具 | 「本机 MCP 工具（任务级）」 | ✅ 已有 MCP 通道；❌ 工具全是「查/看/引导」，没有「帮我分析/转写/搜索」这类**任务执行型**工具（除了 voice/stt 底层没接到 MCP） |
| `lib/stt.js` / `voice.js` / `recorder.js` | whisper.cpp 离线转写、edge-tts 播报、录音 | 「语音转写」 | ✅ 本机转写已有；可接 Deepgram/AssemblyAI 作为云端补充（P4） |
| `lib/reminders.js` / `notify.js` | 到期提醒（catalog/canonical/claims 只读）+ SMTP/IM webhook | 「到期降权/提醒」 | ✅ 可复用 |
| `lib/vault.js` / `secrets.js` | 本机 AES vault（~/.srv）+ 远程 43 同步 | 「key 留本机 vault」 | ✅ 合规 |
| `tools/quota-push.js` | canonical 免费额度 JSON 推到 165/43 | 「服务器下发目录」 | ✅ 目录型同步可保留；⚠️ 需明确不含 key/提示词 |
| 能力注册表 `data/capabilities.json` | 11 项能力（server/model/domain/site/marketing），free 相关 3 项为 beta | — | 需新增 gateway/聚合类能力条目 |
| `data/platform-clis.json`（36 家） | 各**API 平台**的官方 CLI 安装/校验信息（aliyun/bl/chelper 等） | 「官方 CLI 有 headless」 | ⚠️ 这是「管线上 API 的 CLI」，**不是报告 B 类的产品 CLI（OpenCode/Copilot/Grok Build/Kiro/Qoder）**，没有 opencode/copilot/grok/kilo |

**基线测试**：`npm test` 188+ → 现 56 个测试文件（含 freequota/freeconnect/free_summary/plans/models/reminders/notify 等）。

---

## 2. 与报告逐项对照（差距矩阵）

### 2.1 分类口径（报告第 1 节 / 第 2 节）

报告要求每条资源标 **类别 1/2/3/4/5**（1 API / 2 CLI headless / 3 MCP·SDK / 4 网页·App·订阅 / 5 异步产品入口），**只有 1、以及条款允许且免费真能跑的 2/3 算粮**；4/5 不计容量、只做说明/提醒。

| 现状 | 差距 |
|---|---|
| `free-quotas.json` 只有 `mode`（inspect/claim/free_models/research/unsupported），是**动作类型**不是**类别** | ❌ 无 category / channel / allowed 三列；无法自动算「哪些能进粮仓」 |
| `free_summary.js` 把 4 类的（如 魔搭签到、Trae 积分）根本没收录，或与 1 类混在一个「免费额度」列表里 | ❌ 没有「界面与可聚合粮分开显示」 |

### 2.2 四类适配器（报告第 3 节）

| 适配器 | 报告要求 | 现状 | 差距 |
|---|---|---|---|
| ① API 直调 | 统一请求/流式/用量/错误；每家实测工具调用·结构化输出·思考字段·限流 | **无**（models.js 只有元数据，无调用） | ❌ **最大缺口**：需要 gateway + api adapter |
| ② 官方 CLI 子进程 | 只启动官方程序；非交互 JSON/JSONL；退出码/超时/最小权限；未登录/触限/要审批就停 | **无**（连 spawn 白名单都没有） | ❌ 全新（P2） |
| ③ bridge 弹页 | 首次登录/实名/验证码/建 key/领包确认/防扣费开关 | ✅ `freequota.js` + `flows/*.key.json` + `freeconnect.js` | ⚠️ 形态有，但用途偏「领取额度」，缺「建 key 向导 + vault 写入」的统一入口；缺 4 家 flow |
| ④ 只跳转/提醒 | 第 4 类产品只说明/跳转 | 部分（reminders 只覆盖额度到期） | ❌ 缺一条「网页/App 订阅类清单 → 说明+打开」的命令与 MCP 工具 |

### 2.3 状态机（报告第 3 节）

报告：每家一份本机状态 `未登录 → 待人工 → 已登录 → 今日已领/无需领取 → 额度可用 → 限流或过期`。

| 现状 | 差距 |
|---|---|
| `freequota` 的 run 结果状态：`needs_login / inspected / claimed / already / no_rewards / models_listed / models_required / inspect_failed / click_unknown…`，落在 `free-quota-claims.json`（最近 50 次） | ⚠️ 是「单次动作结果」，不是「平台状态」；没有从结果推导出「待人工/已登录/额度可用/限流」的持久状态机；也没有**限流恢复时间**字段 |
| canonical `status`：available/expired/ineligible/unknown/paused | 只有 4-5 个粗态，和报告 6 态不映射 |

### 2.4 三本账（报告第 3 节）

报告：三本账 = 限流型（指定免费模型记限流+实测速度）/ 每日·每周窗口 / 一次性包（剩余估算+到期）。官方能查就读官方，不能查就标「本机估算」，不编总数。

| 现状 | 差距 |
|---|---|
| `lib/quota.js`：4 家余额（deepseek/kimi 余额，openrouter key 限额） | ❌ 无「窗口型」计数器（day/week + reset_at），无「限流型」记录（rpm/rpd + 最近限流时间），无「一次性包」剩余估算 |
| `free_summary.js` 输出总量是**平台公开口径**（`QUOTA_META` 硬编码）不是**本账号** | ❌ 报告要求分清「平台规则」与「本账号余量」，现有只有前者 |

### 2.5 选源与路由（报告第 3 节）

报告：敏感内容不去会记录提示词的免费上游；要工具调用只选实测通过的；普通分析先用快到期的免费包再常设免费；失败只在用户已授权来源间切换；质量不够**明确升付费**不偷偷降档。真无感的是：选源、退避、切换、记账、到期降权、CLI 启动回收。

| 现状 | 差距 |
|---|---|
| 无本地 HTTP 入口；无 router；无 fallback；无「敏感任务」标注 | ❌ **整条缺失**（P1 核心） |
| `plans.js` 只有「告诉你怎么选」的静态文字 | 可保留为「选型表」，但不能替代运行时路由 |

### 2.6 第一期 8 家覆盖度（报告第 4 节）

| 平台 | 类别 | free-quotas 目录 | key 页/flow | 额度查询 | 能直接进粮仓？ |
|---|---|---|---|---|---|
| 智谱 BigModel | 1+3 | ✅ free_models（2 个 static） | ✅ free-key-pages；❌ 无 flow | ❌ | 缺 adapter + flow |
| 七牛 Conatus | 1 | ✅ claim + inspect（含 base_url/model_id/规则说明） | ✅ flow model.qiniu.key | ❌ | 缺 adapter；12-31 停 |
| 硅基流动 | 1+3 | ✅ free_models（parser） | ✅ flow silicon.key | ❌ | 缺 adapter |
| Kilo | 1 | ❌ 无 | ❌ 无 | ❌ | 全新 |
| OpenRouter | 1 | ✅ free_models（api parser） | ❌ 无 flow（有 free-key-pages） | ✅ quota adapter | 缺 flow + adapter |
| Cloudflare Workers AI | 1 | ❌ 无 | ❌ 无 | ❌ | 全新 |
| Tavily | 1+3 | ❌ 无 | ❌ 无 | ❌ | 全新（还需 search 工具） |
| OpenCode CLI | 2/3 | ❌ 无 | ❌ 无 | — | 全新（CLI 腿验证） |

> 8 家里：0 家能「本机跑通调用」；5 家有目录/页面基础；3 家（Kilo/Cloudflare/Tavily）完全空白，外加 OpenCode CLI 完全空白。

### 2.7 合规/边界（报告第 5 节）

| 报告红线 | 现状 | 风险 |
|---|---|---|
| 不抓 cookie、不反代、不模拟网页、不碰未公开接口 | bridge 是用户自己的已登录 Chrome 扩展驱动；key 在本地 vault | ✅ 基本合规（且不采集 cookie 值到服务器） |
| 条款先于形态 | `freequota` 对 TokenHub 自动点「全选领取」、七牛/百炼「立即领取」 | ⚠️ 报告把「没明文允许程序领取」归到「只能提醒和一键确认」，建议给 claim 项加 `requires_user_confirm`，默认 `--confirm` 才点；每日自动任务不得自动 claim |
| 敏感数据 | `plans`/`models` 无数据策略字段（哪些上游记录提示词） | ❌ 需在目录里加 `data_policy`（如 kilo 上游可能记 prompt、NVIDIA 试用记录 IO、Gemini 免费档用于改进） |
| 不上传提示词/key | quota-push 只推目录 canonical | ✅；但 claim 结果/ledger 要不要上报得定（见 §6） |

---

## 3. 目标架构（落在现有 client 里的样子）

```
用户 agent ──(OpenAI 兼容 127.0.0.1:8788)──► gateway.js
                                              ├─ router.js（选源/敏感策略/退避/切换/升级付费）
                                              │     ├─ adapters/api.js   → 各家 OpenAI 兼容端点（key 从 vault）
                                              │     ├─ adapters/cli.js   → spawn 官方 CLI（opencode 等）
                                              │     └─ adapters/bridge.js（人工门，不参与自动路由）
                                              ├─ ledger.js（三本账 + 状态机，落 appDir/free-ledger.json）
                                              └─ catalog（data/free-resources.json）

用户 agent ──(MCP stdio)──► mcp_server.js
                              ├─ srvprice_free_inventory / free_router_models（读 catalog/ledger）
                              ├─ srvprice_web_search（Tavily 等，P3）
                              └─ 任务级工具（analyze-dir → CLI，transcribe → stt/云端，P2+）
```

与现有模块的接法：
- `freequota.js` / `flows` / `freeconnect.js`：只负责「人工门后把 key 弄进 vault」这一步（bridge 适配器）；**不再上架**。
- `free_summary.js` / `plans.js`：改为读新目录数据；仍是「说明型」，不参与路由。
- `quota.js`：并入 `ledger.js` 的「官方可查」探针（openrouter 等）。
- `reminders.js` / `notify.js`：读 ledger 的 `expires_at` / `rate_limit_until`。

---

## 4. 数据设计（P0）

新增 `data/free-resources.json`（或扩 `free-quotas.json`，建议新文件 + 别名，避免破坏 165 canonical 管线）：

```jsonc
{
  "version": 1, "updated_at": "2026-12-16",
  "items": [
    {
      "id": "zhipu",
      "label": "智谱 BigModel",
      "aliases": ["bigmodel", "zhipuai"],
      "category": 1,                       // 1 API / 2 CLI / 3 MCP·SDK / 4 网页订阅 / 5 异步入口
      "channel": "api",                    // api | cli | mcp | bridge | notice
      "counts_as_fuel": true,              // category∈{1,2,3} 且条款允许才 true
      "free_what": "GLM-4.7-Flash 等指定模型零单价",
      "amount": { "text": "限流未公布；新人包未核实", "tokens_total": null, "tokens_daily": null, "reset": null, "expires_at": null },
      "human_gates": ["注册", "key"],
      "data_policy": "free_tier_may_improve", // sensitive: false 时 router 才会选
      "sensitive_safe": false,
      "source_url": "https://docs.bigmodel.cn/cn/guide/start/pricing",
      "verified_at": "2026-12-16",
      "client_steps": "直调复核过的免费模型，定期复核名单",
      "adapter": { "kind": "api", "base_url": "https://open.bigmodel.cn/api/paas/v4", "vault_name": "MODEL_ZHIPU_KEY", "env": "ZHIPUAI_API_KEY" }
    },
    {
      "id": "muse", "label": "Muse 产品",
      "category": 4, "channel": "notice", "counts_as_fuel": false,
      "free_what": "免费有限额；48h 邀请窗口",
      "amount": { "text": "1亿/周未核实" },
      "human_gates": ["可用地区", "个人账号", "产品内审批"],
      "client_steps": "只说明；用户自己在官方入口用，不代提交、不编排、不读回、不计容量"
    }
  ]
}
```

校验规则（新 `lib/free_resources.js` + 测试）：
- `counts_as_fuel === true` 必须 `category ∈ {1,2,3}` 且 `channel ∈ {api,cli,mcp}`；`category 4/5` 必须 `counts_as_fuel === false`。
- `channel === 'api'` 必须有 `adapter.base_url` + `vault_name` or `env`。
- `channel === 'cli'` 必须有 `adapter.cli`（bin 名/子命令模板）。
- 任何 `key`/`token`/`secret` 原文不得入数据（测试断言）。

CLI：
- `srvprice-client free inventory [--category 1,2,3] [--fuel-only] [--json]`
- `srvprice-client free inventory --vendor <id>`（单家详情）

改：
- `free_summary.js` 的 `QUOTA_META` 迁到 catalog 的 `amount` 字段，文本仍可生成（保留旧 QUOTA_META 作 fallback 一个版本）。

---

## 5. 分期实施计划

### P0 · 目录与口径统一（0.5–1 天）
- [ ] `data/free-resources.json`：录入报告「资源总表」全量 ~38 行（category/channel/counts_as_fuel/free_what/量级/重置/人工门/我们能做到哪步/data_policy/source_url/verified_at）。
- [ ] `lib/free_resources.js`：load/validate/query + 别名表。
- [ ] `free_summary.js` 数据源切新目录（旧硬编码留 fallback）；`plans.js` 可读其 `amount`。
- [ ] CLI `free inventory`；能力注册表加 `model.free_inventory`。
- [ ] `test/free-resources.test.js`（>15 用例：分类约束/燃料判定/无密钥/别名/查询）。
- **验收**：`free inventory --fuel-only --json` 能列出报告中所有 1/2/3 类且条款允许的资源；4/5 类永远不会出现在 `--fuel-only`。

### P1 · 本机 gateway + API 适配器 + 账本 + 路由（2–3 天，核心）
- [ ] `lib/gateway.js`：HTTP server，默认 `127.0.0.1:8788`（env `SRVPRICE_GATEWAY_PORT`；只 bind loopback；可选 Bearer）；
  - `GET /v1/models` → 当前可用模型 + 来源（不含 key）
  - `POST /v1/chat/completions` → 非流式 + 流式（SSE 透传）
  - `GET /health` → ledger 摘要
  - 起步只实现 OpenAI chat 形态；`/v1/messages` 可后续
- [ ] `lib/adapters/api.js`：通用 OpenAI 兼容适配器（base_url + vault key + 超时 + 错误分类 401/402/429/5xx + usage 提取 + 思考字段透传策略）。
- [ ] `lib/router.js`：
  - 候选 = catalog 中 `counts_as_fuel && channel==='api'` 且本机 vault 有 key 的条目（+ 用户自己的付费 model-vendors 作为「明确升付费」层）
  - 选中规则：`sensitive_safe` 过滤 → ledger 状态可用 → 过期近的一次性包优先 → 常设免费 → 付费（要显式 `paid: true` 或 `mode: auto-paid` 才切，不偷偷切）
  - 429/限流：`recordRateLimit(until)` → 同一请求尝试下一个候选（最多 N=2），全失败返回结构化错误（含各候选原因）
  - 响应头/正文标注实际使用的来源（`x-srvprice-source: zhipu/qiniu/...`）
- [ ] `lib/ledger.js`（`appDir/free-ledger.json`，0600）：
  ```jsonc
  { "vendors": { "openrouter": { "state":"available|rate_limited|expired|needs_human|configured",
      "last_ok_at": "...", "last_error": "...",
      "rate_limit": { "until": "...", "rpm": null, "rpd": null, "source": "header|estimate" },
      "windows": [{ "kind":"day|week", "used":3, "limit":50, "reset_at":"..." }],
      "credits": [{ "remaining": 98000000, "estimated": true, "expires_at": "2026-12-31T23:59:59+08:00", "basis":"catalog" }] } } }
  ```
  - `recordOk(vendor, usage)` / `recordError(vendor, {status, reason})` / `recordReset(vendor, headers)` / `summary()`
  - 「官方可查」探针：把 `quota.js` 的 4 家适配器调用后回填（openrouter 返回 limit_remaining 等）
- [ ] `bin/srvprice-client.js`：`gateway start|status|models|health`（`up` 时可选拉起）；`free ledger [--json]`。
- [ ] MCP：`srvprice_free_router_models`（返回可用模型 + 如何调本机 endpoint）；`free_summary` 文本带「本机入口 http://127.0.0.1:8788/v1」。
- [ ] 测试：`test/gateway.test.js`（起 server 打 mock 上游/流式/429 切换/model 列表）、`test/ledger.test.js`、`test/router.test.js`。
- **验收**（可用 0 成本方式）：mock 上游 200/429/402 各跑通；真实只测一只 key（openrouter 或智谱，本机有 vault 时）。

### P2 · 官方 CLI 子进程腿（1 天，验证 OpenCode）
- [ ] `lib/cli_runner.js`：白名单可执行（`opencode`；后续 grok/copilot）；`spawn(bin, argv, {shell:false, env: 白名单})`；超时杀进程树；结果 JSON/JSONL 解析；退出码分类（ok / not_logged_in / rate_limited / needs_approval / error）；**不自动登录、不自动重试人工门**。
- [ ] `lib/adapters/cli_opencode.js`：检测本地 `opencode`（which/where）→ 版本 → `opencode run` 参数模板（放数据文件 `data/cli-adapters.json`，别写死）；「只读分析」任务先跑。
- [ ] CLI `free cli doctor`（列出已装 CLI、登录态提示）；MCP 增加任务级工具（如 `srvprice_task_analyze` → 调 OpenCode CLI，返回摘要 + 来源）。
- [ ] 测试：fixture 假 CLI（test/fixtures/fake-opencode.js）覆盖退出码/超时/JSON 解析；不依赖真实安装。
- **验收**：在装了 `opencode` 的机器上，`free cli doctor` 显示 ok；假 CLI 全绿。

### P3 · 第一批补全 + 人工门归位（1 天）
- [ ] 给 8 家里缺的 4 家建 key 页流程与目录：`flows/model.openrouter.key.json`、`model.cloudflare.key.json`、`model.tavily.key.json`、`model.kilo.key.json`（照现有 `model.silicon.key.json` 模板，登录墙 + 建 key 提示）；`data/free-key-pages.json` 加对应条目。
- [ ] `lib/tavily.js` + MCP `srvprice_web_search`（search/extract；key 从 vault；不在日志打印 key）。
- [ ] `freequota.js`：claim 类条目加 `requires_user_confirm: true` 字段与 `--confirm` 门；文档与每日自动 sync 明确「不自动 claim」；把 TokenHub「全选领取」标为「本人一键确认」而非无人值守。
- [ ] `freeconnect.js`：拆分「本地只写 vault」为默认行为；「上架 tokenexchage」改为显式子命令（或移到另一模块），不再混在免费资源主流程里。
- [ ] `quota.js`：ledger 探针接 openrouter（已有）；补 cloudflare（Neurons 无公开余额 API → unknown）等，查不到保持 unknown（不编）。
- **验收**：`free inventory` + `free ledger` + gateway models 能覆盖第一期 8 家（可用/待人工分开列）。

### P4 · 第二批与语音（2–4 天，按价值触发）
- [ ] 百炼/TokenHub 防扣费人工门（`--confirm` 步骤 + 「用完即停」说明），沿用现有 flows。
- [ ] API 适配器扩：NVIDIA NIM（试用/非敏感）、Cohere（试用口径）、Groq（逐模型限速，读响应头）、Requesty、Vercel（付款即失去 free credits 要提示）、Jina（一次性）。
- [ ] 语音：Deepgram（200 credits）与 AssemblyAI（50）走 api adapter 转写；和现有 `stt.js`（whisper.cpp 离线）形成「离线优先、云端兜底」策略。
- [ ] CLI 腿扩：Grok Build CLI / Copilot CLI 实测（先只读分析 + 触限退出码 + JSON 形态）。
- [ ] Qoder 试用（14 天）后置；Kiro 后置。

### 不做（明确写死）
- 任何网页/App 积分签到类自动化（魔搭、Trae、WorkBuddy、CodeBuddy、Qoder 签到、即梦等）：只 `notice` 展示 + 打开官方页。
- agy（条款不允许）、Claude Code 免费层、xAI 免费层（无免费）、Muse 产品内调用。
- 抓 cookie/反代/未公开接口抽额度 → 不进 client 粮仓（Kiro 101 代理属内部实验，不进客户产品）。

---

## 6. 需要 zhao 拍板的点

1. **gateway 端口与服务形态**：新增本机 `127.0.0.1:8788`（仅 loopback）并让 `srvprice-client up` 可选拉起（不默认？）——是否同意。
2. **freeconnect 的市场「上架」**：是否从免费聚合主流程剥离（默认只写本机 vault + 本机 gateway），需要上架时再走显式子命令。
3. **freequota claim 降级**：现有 TokenHub「全选领取/立即领取」是否改成「本人确认」（加 `--confirm` 且每日任务不自动点）。
4. **账本/状态是否上行服务器**（165/43）：建议只上行「目录 canonical + 平台规则」，**不上行** 用户本机 usage/ledger（或只上行匿名汇总、需用户同意）。
5. **OpenCode CLI 腿是否开做**（需要本机装 opencode；若不想立刻碰 CLI 可先 P0–P1）。
6. **提示词敏感策略默认值**：`sensitive_safe` 默认 false（=不用于敏感内容），是否认可。

---

## 7. 工作量与顺序建议（合计约 5–6 人日到可用）

| 阶段 | 内容 | 估时 | 依赖 |
|---|---|---|---|
| P0 | 目录/口径/CLI/tests | 0.5–1 d | 无 |
| P1 | gateway + api adapter + ledger + router + MCP | 2–3 d | P0 |
| P2 | CLI runner + OpenCode | 1 d | P0（可并行） |
| P3 | 4 家 key 页 + Tavily 工具 + claim 归位 + freeconnect 拆分 | 1 d | P0/P1 |
| P4 | 第二批 + 语音 | 2–4 d | P1 |

建议：**先 P0 + P1**，一周内让「用户自己的 agent → 本机 8788 → 免费源」跑出第一个端到端；P2/P3 跟上。

---

## 附：本期对照引用的现有文件清单

- `lib/freequota.js`、`lib/free_summary.js`、`lib/freeconnect.js`、`lib/quota.js`、`lib/plans.js`、`lib/models.js`、`lib/mcp_server.js`、`lib/main_features.js`、`lib/capabilities.js`、`lib/reminders.js`、`lib/notify.js`、`lib/stt.js`、`lib/vault.js`
- `data/free-quotas.json`（23 条）、`data/free-key-pages.json`、`data/model-vendors.json`、`data/platform-capabilities.json`（36 家）、`data/platform-clis.json`（36 家）、`data/savings-snapshot.json`、`data/capabilities.json`（registry 2026.12.13.1）
- `flows/model.{silicon,qiniu,dashscope,poixe,aihubmix,modelverse,novita,dmx,volcengine}.*.json`
- `docs/free-quota-phase1.md`、`docs/features.md`
