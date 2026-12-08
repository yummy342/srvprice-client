# 失败码 → 处理

先看 `status --json` 的 `human_actions`；没有人工动作再看 `jobs[].note` / `raw.code`。

| code | 含义 | Agent 怎么做 |
|---|---|---|
| `bridge_not_connected` | 本地桥没起 / 扩展没连 | `SPC up`；`SPC chrome --verify`；仍失败看配对页 |
| `mcp_disconnected` | MCP 服务或扩展 MCP 通道断开 | `SPC mcp`；`SPC up` 会重启 MCP；保持 Chrome 打开 |
| `extension_not_connected` | 扩展被关/热载中 | `SPC chrome --restart`，等 5–30 秒自动配对 |
| `login_required` | publisher 未登录 | 让用户终端执行 `srvprice-client login` |
| `login` / `login_required`（平台） | 平台未登录 | 呈现 human_action，用户登录后 autoCheck 自动续跑 |
| `captcha` | 滑块/短信/人机 | 让用户在专用 Chrome 里过；不要代过 |
| `authorization` | 扩展 debugger 未授权 / 账号未放行 | 扩展弹窗点「启用高级操作」；或管理员加白名单 |
| `chrome_load_extension_blocked` | Chrome 拒绝 `--load-extension` | 一次性手动加载 `<home>/extension`；记录到用户说明 |
| `flow_not_active` | flow 还是 draft | 正常：已建草稿。要自动发布先 `flow doctor --live --promote` |
| `no_flow` | 该平台没有 publish flow | 同上；不要重试 |
| `flow_failed` | 发布流程某步失败 | 看 `stoppedAt`；保留标签页给用户；不要自动重试点发布 |
| `publish_url_not_found` | 已点发布但没抓到 URL | 打开草稿/文章页让用户确认回填；不要重复点 |
| `job_timeout` | flow 超过 15 分钟 | 看现场页面；`status` 后人工决定 |
| `retry_needs_human` | 重试任务不自动点发布（防重复） | 人工确认 |
| `draft_only` | 显式草稿模式 | 不是错误 |
| `compliance_block` | 内容合规 422 | 按 issues 改稿；tokenexchage 稿件要带 `meta.brand=tokenexchage` |
| `channel_disabled` | 渠道策略 disabled | 控制台启用或换平台 |
| `tier3` | 体裁不符，管线不投（如什么值得买） | 不投；不要重试 |
| `lease_lost` | 租约过期/被其他 worker 接管 | 自动 requeue；频繁出现检查是否多开 worker |
| `mcp_task_unknown` | MCP 任务状态未知 | 自动 requeue；连续出现看 MCP 日志 |
| `publisher_403` | 账号未获发布控制台授权 | 管理员 `PUBLISHER_ALLOWED_LOGINS` 放行 |
| `database is locked` | 101 SQLite 长事务 | 等服务恢复；不要猛重试 |

## 不要做的事

- 不要连续重试已经 `failed` 不可重试的 job（可能已建草稿，重复发布）。
- 不要把 `drafted` 说成「已发布」。
- 不要在聊天里让用户粘贴密码/Token/Cookie。
- 不要修改 101 生产数据库；需要状态修复走 `article mark-published` / publisher 接口。
