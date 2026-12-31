# srvprice-client 现有功能总览（2026-12-28）

> 面向 agent / 用户的稳定功能清单。MCP 工具 26 个；能力注册表 17 项（2026.12.31.1）；CLI 命令按能力线分组。
> 当前版本：0.2.28（npm 已发布 0.2.28；新增 `srvc geo report`——从 xgeo 看板拉项目状态出 GEO 报告（MCP 工具 `srvprice_geo_report`，能力 geo.report）；扩展新增 side panel 侧边栏（配对/bridge/当前页 cookie/快捷入口）与草稿模式/同步补丁；测试 510）。。

## 一句话启动

- 终端/agent 里输入 **`srvc`**：直接输出 7 个主功能菜单。
- Claude Code 技能：**`/srvc`**（`init` 会同时安装 `srv-publish` 与 `srvc` 两个技能）。
- MCP 已接入时：调用 `srvprice_main_features` 取同一份菜单。

## 0. MCP 接入后的 7 个主功能（用户视角）

> 接入时 `initialize` 会先列出这 7 项；工具 `srvprice_main_features` 可随时重取；CLI `features` 同源。

1. **营销发布新建**：写稿/配图并发布到你自己的平台账号（默认草稿）。工具 `srvprice_marketing_publish`。
2. **免费模型接入**：盘点各平台免费模型清单并接入聚合/上架。工具 `srvprice_model_free_models`、`srvprice_model_freequota_connect`。
3. **免费额度接入**：控制台领取免费额度 → 抓 key 入 vault → 上架 tokenexchage。工具 `srvprice_model_freequota`、`srvprice_model_freequota_connect`。
4. **大模型节省方案**：指定模型的 5 类省钱方案（免费/资源包/节省计划/市场在售/Token Plan）。工具 `srvprice_find_plan`、`srvprice_model_savings_plan`、`srvprice_token_plans`。
5. **服务器节省方案**：按配置与三年总成本比价，含新客优惠、续费价与套餐建议。工具 `srvprice_server_compare`、`srvprice_server_purchase`。
6. **域名比价**：首年/续费/转移价跨注册商比较与购买入口。工具 `srvprice_domain_compare`。
7. **建站方案**：按主体与用途给收款渠道、模板建议（未实测如实标注）、上线前检查清单与建站流程（数据来自建小站公开接口）；工具 `srvprice_site_guide`、CLI `site guide --subject hk --goal store`。

## A. 模型省钱与免费资源（本次重点）

### A1. MCP 工具
| 工具 | 作用 |
|---|---|
| `srvprice_free_summary` | 免费资源总览：可领免费额度（平台+总量）、免费模型（平台+数量）。初始化时也会自动附带。 |
| `srvprice_find_plan` | 指定模型 → 节省方案五类：①免费额度 ②资源包 ③节省计划 ④tokenexchage 其他卖家在售 ⑤Token Plan，附返利/按量价目。 |
| `srvprice_best_plan` | 最优组合/最优选择：模型 + 月用量 → 免费先抵、资源包/Token Plan/节省计划/市场在售按覆盖成本升序，给最优选择 + 组合 + 自动化下一步（三条路可选：直接使用 / 从 tokenexchage 择优使用 / 在 tokenexchage 售出·买入）。 |
| `srvprice_tokenexchage_market` | tokenexchage 市场：list 公开在售 / best 择优 / buy 订阅租用 / sell 上架自己的 key / withdraw / unsub / my（写操作需 yes:true + 登录）。 |
| `srvprice_token_plans` | 选 Token Plan：按平台或模型列出套餐、参考价、官方入口（人工门）。 |
| `srvprice_model_recommend` | 按任务类型推荐模型与平台（半自动，不代付）。 |
| `srvprice_model_freequota` / `_connect` / `free_models` | 免费额度领取 / 领后抓 key 入 vault+tokenexchage 上架 / 免费模型清单聚合。 |

### A2. CLI
```bash
quota summary [--json]                       # 免费资源总览（同 free_summary）
plan find --model <name> [--json]            # 指定模型找节省方案（5 类）
plan best --model <name> --tokens <月用量> [--months N] [--json]   # 最优组合/最优选择（免费先抵、覆盖成本升序）
plan auto --model <name> --tokens <月用量> [--yes]                 # 个人号自动化：最优组合 + 免费额度自动领取/接入（默认 dry-run）
tokenexchage use --model <name> [--platform p] [--max-price N] [--offering id] [--yes]   # 从 tokenexchage 择优使用（租用/买入；默认 dry-run）
tokenexchage sell --platform <p> --price <积分/百万> [--model m] [--key-id id] [--yes]  # 在 tokenexchage 售出（上架自己的 key）
tokenexchage withdraw <offering_id> [--yes] ｜ tokenexchage unsub <sub_id> [--yes]      # 下架 / 退租
plan token [--platform X] [--model Y]        # 选 Token Plan（具体档位+价格+入口）
plan snapshot [--json]                       # 价格快照元信息（as_of/档位统计）
quota claim/models/reminders/publish/push    # 领取、模型清单、到期提醒、canonical 生成/推送
free connect [--vendor x] [--from-vault] [--capture-only] [--dry-run] [--model M]
```

### A3. 数据与快照
- 免费额度 canonical：`https://www.srvprice.com/api/free-quotas`（165）；已推 43。23 条：available 13 / ineligible 1 / expired 5 / unknown 4；免费模型 137 个（可用 32）。
- 价格快照：`client/data/savings-snapshot.json`，**as_of 2026-12-13**；20 平台、资源包 7 档、节省计划 1 档、Token Plan 40 档。
- 模型快照：`https://www.srvprice.com/api/model-snapshot`（进程内缓存 10 分钟；离线回退 `data/model-vendors.json`）。
- 市场在售：实时 `https://tokenexchage.com/api/gateway/usage/listings`（按平台/模型过滤、按价排序）。
- 模型名归一化 + `applies_to` 资源包过滤 + `model_hosts` 快照缺口补充（如 DeepSeek V4.1 Flash→火山/百炼/ModelVerse/Mistral）。

### A4. 五类节省方案口径
1. **免费额度**：平台新用户/活动额度（如百炼 100 万/90 天、七牛 1 亿/日）。
2. **资源包**：预付 Token 包（当前有具体价格的是百炼 qwen-plus/max；只对对应模型生效）。
3. **节省计划**：承诺消费换折扣（百炼 AI 通用型最高 5.3 折；C 类模型原价 1:1 不打折）。
4. **tokenexchage 其他卖家**：市场实时在售（按平台/模型过滤，显示价/额度/到期）。
5. **Token Plan**：订阅套餐（腾讯通用/Hy/企业、千帆 9 档、智谱 GLM Coding、火山 Agent Plan、七牛 OPC/企业、MiniMax M Plan、讯飞、Novita 等）。

## B. 免费 key 接入与上架
- `free connect`：抓 key → 本地 vault（`MODEL_<V>_KEY`）→ tokenexchage `user_keys` → 上架 `usage_offerings`；支持 `--from-vault`、`--dry-run`、`--capture-only`、`--model`。
- 占位/打码 key 守卫；key 不出 vault 边界（vault 子进程内完成用 key 动作）。
- 当前 tokenexchage listing **12 条**：silicon、baidu、xunfei、tencent、bytedance、openrouter、zhipu、qiniu×2、cohere、astraflow(ModelVerse)、agnes。
- 额度用完硬停（402）在网关侧在线。

## C. 推荐 / 邀请配置
- 签名配置端点：`https://www.srvprice.com/invite-config.json`（Ed25519；私钥 vault `INVITE_CONFIG_SIGN_KEY`；当前 v2026121304，13 条/9 活）。
- `referral list|open <id> [--yes]`：验签、版本不降级、失败回退官方入口；**只有 `open --yes` 会打开浏览器**，领取/API/后台同步不静默带链。
- 运行时 `invite-links.json` 仅本机开发缓存；客户机应由服务端下发签名版本。

## D. 服务器 / 域名 / 购买
- `list`（只读资源）、`prices`（周快照）、`compare <domain>`（域名首年/续费比价）、`purchase list/show/open/done`。
- MCP：`srvprice_server_compare`、`srvprice_server_purchase`、`srvprice_domain_compare`。
- CPS/推广链接归因；付款、实名等均为人工门，不代下单。

## E. 营销发布
- `marketing demo|run|status|setup|settings`：写稿→配图→预览→登录→提交→核验→报告；默认草稿，`--publish` 才发布。
- `article push csdn` / `article publish csdn|zhihu`。
- 扩展 + MCP `srvprice_marketing_publish`（多平台草稿/发布，回抓验证）。

## F. 账号 / 桥 / 扩展 / Cookie
- `start [--pair]`、`status`、`init [--yes]`、`mcp serve`、`login`（含 --srvprice/--local/--tokenexchange）、`accounts`、`logout`、`token`。
- Cookie：`cookies export/import/account/list/save/restore/report/keepalive`（按平台主账号分包，元数据上报 console，不含 cookie 值）。
- `overlay`/`ack`/`probe`/`storage-state`/`step run`/`flow run`；`platforms list/show/gaps`、`platforms clis`。

## G. 软件发版（release）
- GitHub Release（Device Flow/OAuth token）、npm（GitHub Actions OIDC + provenance）、企微/飞书机器人通知；`release` 命令 + 桥 `/release-capture` + 扩展 release-guide。

## H. 其他
- `voice` / `listen`（TTS / 录音+whisper 转写）、`say`（意图路由）、`freemodel key|copy|status`、`tokenexchage market listings|health|subs|offerings`。
- 3 站 canonical：165 `/api/free-quotas`、43 `free_quota_shared.json`、alli。

## I. 安全 / 合规约束（硬性）
- 推荐入口必须用户可见、用户主动点击；不得在 API、领取、后台同步、安装中静默访问推荐链接。
- 腾讯 CPS key 不得出现在任何文件/客户机；如需服务端使用只走 vault。
- 签名配置失败/过期 → 回退官方入口，不阻断核心流程；版本不降级。
- 不读取/记录用户密码、验证码、cookie、API key；登录/实名/付款由用户本人完成。
- tokenexchage 免费额度用尽硬停（402），不回落免费池。

## J. 当前已知缺口
- Mistral：中枢网关 `PLAT_ENDPOINT` 无 mistral 路由，暂不能上架/路由。
- 阿里百炼：现有 DashScope key 免费额度耗尽（FreeTierOnly），需充值或换 key。
- AIHubmix：`:free` 模型渠道下线；Poixe：vault key 无效。
- 千帆：需开通按量后付费（人工计费决定）。
- 站点侧“有/无推荐链接比价名次一致”的排序隔离测试尚未补。
