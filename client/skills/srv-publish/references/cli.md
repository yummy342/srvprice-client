# CLI 参考（0.2.0）

所有命令输出 JSON（部分旧的只在显式 `--json` 时输出）。退出码：

| 码 | 含义 |
|---|---|
| 0 | 成功 |
| 2 | 用法/参数错误 |
| 5 | 依赖/健康检查失败 |
| 6 | 运行时失败（发布失败等） |
| 7 | 需要人工动作（登录/验证码/授权） |

## setup

```bash
srvprice-client setup [--force] [--no-skill] [--project]
```

- 建 `%LOCALAPPDATA%\srvprice-client`（`SRVPRICE_CLIENT_HOME` 可覆盖）
- 生成桥 token、MCP token（DPAPI 加密）
- 复制并校验已打补丁的扩展
- 复制 flows 到用户目录
- 安装 skill 到 `~/.claude/skills/srv-publish`（`--project` 到当前项目）

## login / logout

```bash
srvprice-client login [--user U] [--token T] [--base URL]
srvprice-client logout
```

- 无 `--token` 时提示输入账号/密码；密码不回显。
- 403 → `human_actions[{kind:"authorization"}]`。
- token 存在 DPAPI；`status --json` 不返回明文。

## up / down

```bash
srvprice-client up [--auto-publish] [--draft-only] [--no-chrome] [--platforms a,b] [--account-ids X] [--node-id N]
srvprice-client down [--all]
```

- 默认后台派生 `_supervise` 子进程；`--foreground` 前台运行（调试）。
- 自动端口：桥 8790–8793，MCP 3721–3724；写入 `runtime.json` 复用。
- 扩展连上后自动 `POST /csdn-config`（不需要手工 token/push）。
- `--no-chrome`：不启动专用 Chrome（已有扩展连接时用）。
- `down --all` 同时关闭专用 Chrome。

## status / doctor

```bash
srvprice-client status --json
srvprice-client doctor --json [--fix-safe]
```

`status --json` 契约见 `schemas.md`。
`doctor --fix-safe` 只做安全修复（建目录、生成 token、重拷扩展/flows、装 skill），
绝不代替用户登录/过验证码/授权。

## publish

```bash
srvprice-client publish --file article.md \
  [--platforms zhihu,juejin] [--account-id default] \
  [--draft-only] [--wait] [--wait-timeout 600] [--no-enqueue]
```

Front matter（可选）：

```markdown
---
title: 标题
platforms: [zhihu, juejin]
account_id: default
tags: [云服务器, 出海]
category: 云计算
cover_url: https://.../cover.png
brand: tokenexchage
slug: srvprice
qid: q021
draft_only: true
---
```

- 未写 title 时用正文首个 `# 标题`。
- 相对图片（`assets/x.png`，≤2MB，总量 ≤8MB）自动转 data URI。
- 默认目标 = 17 个 MCP 平台；CSDN 需显式写。
- `--draft-only` 按篇强制草稿（写入 `meta.draft_only`，worker 会遵守）。
- `--wait` 轮询到终态；输出 `jobs[]`、`human_actions[]`、`skip_reasons[]`。

## chrome / mcp

```bash
srvprice-client chrome [--verify] [--restart] [--url URL]
srvprice-client mcp
```

专用 profile：`<home>/chrome-profile`；扩展：`<home>/extension`。
Chrome 用 `--load-extension` + `--disable-features=DisableLoadExtensionCommandLineSwitch`。

## skill

```bash
srvprice-client skill install [--project] [--force]
```

## flow

```bash
srvprice-client flow doctor --platform <平台> [--draft-url URL] [--live] [--promote]
srvprice-client flow sync [--force]
```

- 不给 `--draft-url` 时取该平台最新的 drafted/needs_human job。
- 只有 `--live` 才会真的跑；成功抓到公网 URL 后 `--promote` 才启用。

## 兼容命令

`start`（前台桥）、`article mcp-worker`、`article mcp-doctor`、`article push csdn`、
`article publish`、`csdn-config`、`flows` 等旧命令保留。
