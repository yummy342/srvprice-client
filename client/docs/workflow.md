# 固定发布 workflow（publish.workflow）

cron / 排期只负责触发；发布由固定状态机推进，不经过模型临场选工具。所有转换追加到账本，可复盘、可 resume。

## 入口

```bash
# 1) 先探测并记录各平台登录态（写 platform-state.json；只存结论，不存 cookie 值）
srvprice-client platforms probe

# 2) 有 publish flow 的平台逐个做实草稿验证；成功才提升 active
srvprice-client flow doctor --all
srvprice-client flow doctor --platform zhihu --live --promote
# 或把已有 validated_url 的 flow 提升为 active（未验证会拒绝）
srvprice-client flow promote zhihu

# 3) 固定 workflow（--dry-run 只做 preflight 计划，不 submit）
srvprice-client workflow run --file article.md --platforms zhihu,csdn --publish --dry-run
srvprice-client workflow run --file article.md --platforms zhihu,csdn --publish

# 4) 查看 / 人工门处理后继续 / cron tick（一遍即退）
srvprice-client workflow status [run_id] --summary
srvprice-client workflow resume <run_id>
srvprice-client workflow tick
```

cron 只调 `workflow run` 或 `workflow tick`；人工门（登录/短信/封面/点发布）处理完再 `workflow resume`。

## 状态

```
pending -> preflight -> ready -> submitted -> verified
```

阻塞与分支状态：

| 状态 | reason_code | 处理 |
|---|---|---|
| needs_login | login_required | 在专用 Chrome 登录后 `platforms probe` 再 resume |
| needs_sms | sms_verify | 平台控制台完成短信验证后 resume |
| needs_cover | cover_required | 传 `--cover <url>` |
| needs_tags | tags_required / category_required | 传 `--tags a,b` / `--category` |
| needs_click_publish | draft_created | 草稿已建，人工点发布后 `article mark-published` 或回填 |
| needs_human | flow_not_active | 先 `flow doctor --platform X --live --promote` 再 resume |
| needs_human | verify_failed | 已发布但公网 URL 校验失败，人工核对 |
| retry_wait | transient_error / infra_error | 只对超时/网络/扩展断连等瞬态原因；有次数上限 |
| failed | retry_exhausted / platform_failed | 终态，需 `resume --force` 或重新 `workflow run` |

运行状态：`waiting`（等外部 job/重试）、`done`（全部 verified）、`needs_human`、`failed`。

## 落盘

- `workflows/<run_id>/state.json`：run 状态、article_id、各平台状态与 URL。
- `workflows/<run_id>/steps.jsonl`：每次转换一行（ts/platform/from/to/action/reason_code/job_id/draft_url/http_status/attempts），字段已脱敏。
- `platform-state.json`：按 `platform|account` 记录 `logged_in / checked_at / reason / probe_source / last_probe_error / cookie_saved_at`（cookie 只记元数据）。
- publisher 侧仍是 `/api/articles`、`/api/jobs` 的源头；`workflow status --summary` 输出各 reason_code 计数。

## 策略来源

`lib/publishpolicy.js` 合并 `formats.platformConf`（`mcp_route/auto_publish/requires/login_url/flow`）与历史 `MANUAL_ONLY`、`DEFAULT_AUTO_PUBLISH` 名单；`lib/mcpworker.js` 与 `lib/publishflow.js` 共用同一判断，避免两套口径。


## 每日发布（--today / daily）与 agent 一句话调用

```bash
# 每天用的配置（不存凭据）
srvprice-client workflow config --set article_dir=C:/path/articles --set file_pattern={{date}}.md \
  --set platforms=zhihu,juejin,jianshu --set publish=true --set tags=AI工具,效率工具 --set category=人工智能 \
  --set cover_url=https://... --set notify_cmd="node notify.js"

# 固定入口：按 workflow.json 找当天文章并跑完整状态机（cron 只调这一条）
srvprice-client workflow daily
srvprice-client workflow run --today --dry-run

# 人工门处理完
srvprice-client workflow resume <run_id>
```

- 每天配置在 `AppData/Local/srvprice-client/workflow.json`；`workflow daily` 写 `workflow-report.json` 并追加 `daily-runs.jsonl`；配置了 `notify_cmd` 时通过环境变量 `SRVPRICE_WORKFLOW_RESULT/STATUS/DATE` 传入结果。
- MCP 工具 `srvprice_workflow_run` / `srvprice_workflow_status`（能力 `marketing.workflow`）：agent 收到“把这篇文章发出去/每天发布”只调一次工具，拿到每个平台的状态、原因码、草稿/公网 URL 和 `human_actions`。
- 行为口径：登录态是唯一 preflight 硬前置；缺封面/标签/分类只记 warnings；`--publish` 模式下 flow active 的平台自动发布，其余平台由 extension 建草稿并在专用 Chrome 打开（`needs_click_publish`），不会因为 flow 为 draft 而在 preflight 拦掉。
- worker 对 MCP 同步的瞬态失败先在同一 job attempt 内重试，仍失败才 requeue；`job-markers.json` 记录上次结果，`requeue` 后的重试允许自动发布，已点过发布的重试仍转人工。
