# 免费额度自动获取 · 第一期（优先批）

状态：2026-12-03 框架完成，首批跑通 bailian / qiniu / 智谱 / 火山 / TokenHub（模型清单）/ 硅基 / AIHubmix / Poixe。范围是“有明确领取页”的优先批；登录/实名/验证码停人工，不注册、不付款。

## 数据与命令

- 目录：`data/free-quotas.json`（mode: `inspect | claim | research | unsupported | free_models`）
- CLI：

```bash
node bin/srvprice-client.js quota claim --all --dry-run
node bin/srvprice-client.js quota claim --all
node bin/srvprice-client.js quota claim --vendor bailian --keep-tab
node bin/srvprice-client.js quota models --vendor tokenhub --reuse   # 列出可勾选模型
node bin/srvprice-client.js quota claim --vendor tokenhub --all-models  # 全选领取
node bin/srvprice-client.js quota models --vendor poixe              # free_models 清单
```

- TokenHub 领取流程（全部走 bridge 扩展动作）：打开 overview → 等「已领资源」→ 点「领取」开弹窗 → 按 `claim_categories`（语言/视觉/多模态/向量/语音）逐个 `click_in` 切分类、轮询「全选（已选/总数）」并全选 → 点「立即领取」→ 轮询成功弹窗 → 「确定」+「暂不领取」关闭，用「已领资源 N/M」计数做提交前后校验。已领过的模型再次提交为 no-op（`already`），新上架免费模型会被自动补领。

- `free_models`：只盘点免费模型清单，不领取。catalog 里用 `card_selector` + `parser` 配置：
  - `siliconflow`：模型广场卡片，带 `Free` / `限时免费` 标记；
  - `poixe-pricing`：价格表 `free` 行，调用 ID 为 `<model>:free`；
  - `aihubmix-doc`：官网博客的 `-free` 模型 ID（官网模型列表不标免费），`full_text: true`。
  - 扩展动作：`list_cards`（按选择器列卡片文本）、`frames_text` 的 `from/limit`（分页读长页）、`outer_html` 的 `up`（上溯卡片容器）、`perf_urls` 的 `max_len`（上限 1000、query token 脱敏）、`net_start`/`net_dump`（MAIN world 拦截 fetch/XHR 的 URL/方法；**默认不记录请求体**，需要时显式 `capture_bodies: true`，URL/body 均做 token 脱敏，`net_dump` 读后默认清空）。
  - 控制台是微前端且 SDK 会缓存原生 fetch，诊断内部接口要用 `net_start` → 触发 UI → `net_dump`，再对捕获的 URL/body 用 `page_fetch` 复放。`page_fetch` 默认只允许同源，跨源需显式 `allow_cross_origin: true`。

- 结果落盘：`%LOCALAPPDATA%\srvprice-client\free-quota-claims.json`（只记状态/页面摘要，不含 key）。
- 登录门：检测到登录页会返回 `needs_login` 并保留标签，人工登录后重跑。

## 首批结果

| 厂商 | mode | 结果 | 说明 |
|---|---|---|---|
| 阿里云百炼 | inspect | `inspected` | 免费额度页：有额度模型 67 个，用尽/过期 193 个；记录 qwen4-max 等剩余额度/到期日 |
| 七牛云 | claim | `ineligible` | 邀请奖励仅限个人用户；当前企业账号不可参与 |
| 七牛 Conatus Free | inspect | `inspected` | `qiniu/conatus-free`；认证用户每日 1 亿 Token，单笔充值满 100 元升 10 亿；活动 2026-10-24—12-31，仅活动额度，用完即停；Base `https://api.qnaigc.com/v1` / Anthropic `https://api.qnaigc.com` |
| 智谱 | inspect | `inspected` | 新用户额度注册/实名自动发放，无领取按钮；控制台「财务→资源包」查看额度/到期 |
| 火山方舟 | inspect | `inspected` | 免费推理额度自动发放；控制台「开通管理」查看/开启；协作奖励需实名 |
| 腾讯 TokenHub | claim | `claimed` | 已登录+实名；`--all-models` 按分类全选领取，已领资源 3/66 → **62/66**（语言 33 + 视觉 22 + 多模态 3 + 向量 4）；剩余 4 暂未定位入口 |
| 阶跃 | unsupported | skipped | 15 天体验为邀请制 |
| 硅基流动 | free_models | `models_listed` | 11 个（Xing4.1-Preview 限时免费 + 10 个 Free，9 个已 Deprecated） |
| AIHubmix | free_models | `models_listed` | 官方博客 25 个 `-free` ID；新账号 10 次，充值 $1 后每日 100 次 / 1M tokens |
| Poixe | free_models | `models_listed` | 价格表 82 个 `free` 行，调用 ID 加 `:free`；每日免费配额分大杯/小杯、各组独立 |

## 覆盖扩展（2026-12-04）

按宏观需求报告补齐免费额度覆盖，catalog 从 10 条扩到 **22 条**（5 mode：inspect 12 / claim 2 / free_models 5 / research 1 / unsupported 2）：

- 新增官方/候选：百度千帆（自动发放 17 模型×100 万 tokens/90 天）、讯飞星辰（10 亿 tokens 活动，**已领取** 绑定 `srvprice-free` Key）、小米 MiMo（TTS 限时免费 + 新用户 ¥5）、Cohere（已登录，free trial key）、Mistral（free mode）。
- 新增二转：Novita（免费为 $1 Voucher，需绑卡 → 标 research）、ModelVerse/ UCloud 星图（注册送额度）、API2D（点数口径不一）、DMX（实测未见通用免费，标 research）、Claude（API 无免费，标 unsupported）。
- 新增 free_models：**OpenRouter** 用公开 API `api_url + openrouter-api` 解析（实测 15 个免费变体）；**Agnes** 用 `static_models`（文本/图像/视频无限期免费，限流 ~20 RPM）；**智谱** 用 `static_models`（官方价格页当前免费 API：GLM-4.7-Flash、GLM-4.6V-Flash）。
- 提醒：`quota reminders [--days N] [--out file]` 输出到期/已过期提醒（含 claimed + `validity_days` 倒计时），每日 sync 自动写入 `free-quota-reminders.json`。
- 登录态复核结果：讯飞 `claimed`（10 亿 tokens/31 天，仅绑定 Key）；Cohere `inspected`；Novita `$0` 且需绑卡领 $1 voucher，按用户决定跳过。ModelVerse/星图与 API2D 已 inspect，额度数字需登录后再确认。

## 下一步

1. 提醒已接入每日 sync（`quota reminders` → `free-quota-reminders.json`）；后续可接通知渠道（邮件/IM）。
2. 观察每日 `quota-sync` 对 free_models 的盘点结果是否稳定（Poixe 表格在多标签/后台场景渲染慢，空结果时每 4s 轮询、最多 6 次）。
3. TokenHub 剩余 4/66：接口核验结论——`DescribeFreeTrialPackageList` 返回 62 个免费包(Text 33/Vision 22/MultiModal 3/Embedding 4)，**全部 Active**；`DescribeModelEndpointList` 扫描 TEXT/VISION/MULTIMODAL/EMBEDDING/SPEECH/TOOL，所有 `FreeTrialAvailable` 端点均 `FreeTrialClaimed=true`，语音 0 个免费、工具 0 个免费；唯一未开通的是插件 `web_search`（`ExperienceDailyFreeQuota=100`，`NOT_ACTIVATED`），其「免费体验」走 0 元开通/计价（`CalculatePrice`）流程且当前请求报 xhr-error，暂无法在 bridge 内完成。剩余 4 很可能是插件/体验类计数，模型免费包已全部领完。

## 安全

- 只点配置里的领取按钮；不自动注册、不实名、不付款。
- 页面摘要经过 `sanitize`，不保存 key；不写厂商后台数据。
