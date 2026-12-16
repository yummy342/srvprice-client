# 新电脑接入（发布节点）

一台电脑 = 一个发布节点 = 一个平台账号（`account_id`）。同机要跑第二个账号时，按「双账号」章节完全隔离。

## 0. 先确认端口

| 端口 | 用途 | 说明 |
|---|---|---|
| 8790 | 客户端默认桥端口 | 本机可能被 `aiglade.exe` 占用；被占就换 8791/8792 |
| 8791 | 当前 acc2 节点桥 | 现有机器 |
| 8792 | acc1（第二账号）桥 | 新节点建议 |
| 3721 | CSDN 同步助手 MCP | 默认 |
| 3722 | acc1 的 CSDN MCP | 第二账号 |

检查：

```powershell
netstat -ano | findstr ":8790 :8791 :8792 :3721 :3722"
```

## 1. 安装（npm，推荐）

```bash
npm i -g srvprice-client@0.2.0     # 或 npx -y srvprice-client@0.2.0 <cmd>
srvprice-client setup
srvprice-client login              # 终端里输入 TokenExchage 账号密码
srvprice-client up
```

`up` 会启动独立 Chrome profile，并通过 DevTools Protocol 自动装载扩展
（Chrome 159 已不再认 `--load-extension`；不要再用旧参数）。用户只需在打开的 Chrome 里登录平台。

旧 `srvprice-node.zip` / 计划任务方式仍可用，但不再推荐。

4. 运行安装脚本（端口按实际填）：

```powershell
powershell -ExecutionPolicy Bypass -File portable\scripts\install.ps1 `
  -NodeId node-b -AccountIds acc1 `
  -Platforms juejin,jianshu,segmentfault,51cto `
  -BridgePort 8792 -McpPort 3722 `
  -Prefix srvprice-acc1 -WorkerLog acc1-mcp-worker.log
```

首次会要求输入 `PUBLISHER_TOKEN` 和本节点 CSDN 同步助手的 MCP token（DPAPI 加密存 `data/tokens.secure`）。
`config/node.json` 的 `chrome.extensions` 会自动指向包内 `extension/`，不用手补；如果是从旧包升级，脚本也会自动去掉旧的 `csdn-sync-extension` 路径。

## 2. 配对

1. 浏览器打开 `http://127.0.0.1:<BridgePort>/pair`（例：8792），扩展会自动配对。
2. 扩展弹窗显示「已连接本地桥」。
3. 运行一次：

```powershell
powershell -ExecutionPolicy Bypass -File portable\scripts\push-csdn-config.ps1
```

它会把 DPAPI 里的 CSDN token 自动下发给扩展（MCP 地址也会按本节点端口写入），不用手填。
手动备用：扩展弹窗 →「CSDN 多平台同步」→「打开 CSDN 设置与登录状态」→ 配置 Token 并启用。

## 3. 自检

```powershell
powershell -ExecutionPolicy Bypass -File portable\scripts\doctor.ps1
node bin\srvprice-client.js article mcp-doctor
```

要求：

- `local_bridge.connected=true`
- `mcp.connected=true`
- `platforms.authenticated` 覆盖本节点负责的平台

计划任务应有三个：`<Prefix>-bridge`、`<Prefix>-csdn-mcp`、`<Prefix>-mcp-worker`。

## 4. 平台登录

在**本节点的 Chrome profile** 里登录各平台；publisher 端账号状态要变成 `logged_in`。
不要复制别的账号的 profile，Cookie 会串号。

## 双账号（同一台电脑）

必须「一账号一套」，不能共用一个桥/MCP/profile：

| 资源 | acc2（现有） | acc1（新增） |
|---|---|---|
| Chrome profile | 现有 profile | 独立 `--user-data-dir` |
| 桥 | 8791 | 8792 |
| CSDN MCP | 3721 | 3722 + 新 token |
| worker | `--account-ids acc2 --node-id node-a` | `--account-ids acc1 --node-id node-b` |
| 计划任务前缀 | `srvprice` | `srvprice-acc1` |
| 日志 | `mcp-worker.log` | `acc1-mcp-worker.log` |

要点：

- 两个 worker 的 `account_ids` 不能重叠，否则同平台会发错号。
- 两个 bridge / 两个 CSDN MCP 都只允许单客户端，端口必须不同。
- 同机双账号共用公网 IP，注意平台风控；内容不要重复发布。

## 常见错误

| 现象 | 原因 | 处理 |
|---|---|---|
| `local_bridge.connected=false` | 桥没起或端口不对 | 看 `netstat`，确认扩展 `/pair` 的端口 |
| `mcp.connected=false` | CSDN MCP 没起 / 端口 / token 错 | 看 `data/csdn-mcp.log`，核对 3721/3722 |
| 登录了仍判未登录 | 扩展和 MCP 不在同一 Chrome profile | 用同一 profile 重新加载扩展并配对 |
| 扩展里 CSDN 显示未连接 | token 没下发/不一致 | 跑 `portable\scripts\push-csdn-config.ps1` |
| `预处理需要可用的 HTTP/HTTPS 标签页` | 当前激活标签是设置页/扩展页 | 切到普通 http(s) 页面再重试 |
| worker 不领任务 | `account_ids` 与排期不一致 / node 冲突 | 查 `config/node.json` 与 publisher `nodes` 表 |


## 固定发布 workflow

- `srvprice-client platforms probe`：探测并记录各平台登录态（platform-state.json）
- `srvprice-client workflow run --file <md> --platforms a,b [--publish] [--dry-run]`：确定性发布状态机，账本在 `workflows/<run_id>/`
- cron 只调 `workflow run` / `workflow tick`；人工门处理后 `workflow resume <run_id>`
- 详见 `docs/workflow.md`
