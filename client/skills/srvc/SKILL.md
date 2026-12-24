---
name: srvc
description: srvprice 客户端的一句话入口。用户说 /srvc、srvc、srvprice、省钱、免费额度、免费模型、Token Plan、服务器比价、域名比价、建站方案、营销发布 时使用：先取 7 个主功能菜单，再按意图路由到对应 MCP 工具/CLI。
---

# srvc（一句话启动）

用户说到 srvc / srvprice / 7 大功能 / 省钱 / 免费额度 / 免费模型 / 节省方案 / 域名比价 / 建站方案 / 营销发布 时：

1. 先取主功能菜单：
   ```bash
   srvprice-client features --json
   ```
   （MCP 已接入时等价于调用工具 `srvprice_main_features`；接入说明也会在 initialize 里自动附带。）
2. 按意图路由：
   | 意图 | 首选工具 |
   |---|---|
   | 营销发布新建 | `srvprice_marketing_publish`（`marketing run --new`） |
   | 免费模型接入 | `srvprice_model_free_models` / `srvprice_model_freequota_connect` |
   | 免费额度接入 | `srvprice_model_freequota` / `srvprice_model_freequota_connect` |
   | 大模型节省方案 | `srvprice_find_plan`（指定模型）/ `srvprice_token_plans`（选套餐） |
   | 服务器节省方案 | `srvprice_server_compare` / `srvprice_server_purchase` |
   | 域名比价 | `srvprice_domain_compare` |
   | 建站方案 | `srvprice_site_guide`（`site guide --subject hk --goal store`；未实测模板会如实标注） |
3. 硬规则：
   - 登录、验证码、实名、付款、最终发布确认只由用户本人完成。
   - 不得静默带推荐链接；推荐入口必须用户自己点击。
   - 不得编造价格/额度：用价格快照并标 `as_of`，或如实说"以控制台为准"。
   - 领取/上架改动生产前先给用户看计划（`--dry-run`）。
