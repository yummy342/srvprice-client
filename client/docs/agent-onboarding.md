# Agent 接入（Claude Code / Muse / Codex）

Agent 只通过本仓库 CLI 操作，不直接读平台 Cookie、Key 或 token 文件。

## 1. 运行前由宿主注入环境

由启动器（`run-with-items.js`、vault、DPAPI 脚本）注入：

- `PUBLISHER_TOKEN`（publisher Bearer）
- `CSDN_PUBLISH_MCP_TOKEN`（CSDN 同步助手 MCP）
- `SRVPRICE_CLIENT_PORT`（本机桥端口，例 8791/8792）
- `CSDN_PUBLISH_MCP_URL`（例 `http://127.0.0.1:3721`）
- 可选：`PUBLISHER_BASE`（默认 `https://pub.xgeo.asia`）

Agent 不打印、不落盘这些变量。

## 2. 常用只读命令

```bash
node bin/srvprice-client.js status
node bin/srvprice-client.js article platforms
node bin/srvprice-client.js article mcp-doctor
node bin/srvprice-client.js article dump-stats-page --platform zhihu
node bin/srvprice-client.js tokenexchage market health
```

## 3. 有副作用的命令（需人审）

```bash
node bin/srvprice-client.js article mcp-worker --once --account-ids acc1 --node-id node-b
node bin/srvprice-client.js article publish --article <id>
node bin/srvprice-client.js article mark-published ...
```

规则：

- 发布、点「发布」、改账号状态、重置 job、写数据库都属于有副作用操作，先向人确认。
- 不自动过验证码/扫码；遇到人机门停下，把页面留给人工。
- 不把 token、Key、Cookie 放进对话或日志；发现泄漏先停任务并轮换。

## 4. 接入第二台电脑

按 `docs/new-machine.md` 安装；agent 只需要知道该节点的端口与 `account_id`。
一个 agent 会话只操作一个节点，避免两个账号同时被同一上下文误发。

## 5. 失败时的证据顺序

1. `mcp-doctor`（桥/MCP/平台登录）
2. `article dump-stats-page` / 截图（页面是否登录、是否人机门）
3. worker 日志 `data/mcp-worker-<node>.log`
4. publisher `jobs/publications/events`（账号、状态、last_error）
5. 平台后台人工确认（最后手段）

不要用「页面看起来正常」当成功证据。
