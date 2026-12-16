---
name: srv-publish
description: srvprice client 能力入口。触发说法包括：帮我推广 / 发文章 / 做 GEO / 多平台发布 / 宣传一下我的产品 / 选服务器 / 服务器比价 / 买云主机 / 领免费额度 / 找 API key / 推荐模型 / 域名比价 / 怎么建站。用户说这些话时先运行 srvprice-client capabilities --json 确认能力状态，再按能力注册表给出的命令或固定管路执行。CLI 和扩展负责执行；登录、验证码、授权、付款、最终发布确认只由用户本人完成。
---

# srv-publish

先做能力路由，再做发布。任何推广/发布/选型/额度类请求，第一步都是：

```bash
srvprice-client capabilities --json
```

它返回能力注册表（状态只可能是 available / beta / needs_login / coming_soon）。
按 `command` 或 `demo` 执行；状态不是 available 时如实告诉用户，不要把内测/需登录说成可用。

营销发布优先走固定管路 `srvprice-client marketing run …`（intake→…→verify→report，
每步落盘、可 `--resume` 续跑）；`publish` 只是这条管路的发布腿，不要绕过管路自己拼步骤。

## 固定管路：两种模式，不能混

- **新建文稿**（用户说“写一篇/新建文稿/帮我推广”）：必须走生成管路
  ```bash
  srvprice-client marketing run --new --product "产品" --audience "读者" --platforms zhihu,csdn --confirm
  ```
  草稿由**客户端内置写作器**产出并带 `draft.manifest.json`，新用户无需配环境变量。
  写作模型 key 未就绪时返回人工门（登录 alli 或用 `srvprice-client freemodel key`），**agent 不得自己写正文、不得用 --file/--body 冒充新建**。
  高级用户可用 `SRVPRICE_GENERATE_CMD` 接自己的生成后端。
- **发布已有内容**（用户已经给了 Markdown）：才用
  ```bash
  srvprice-client marketing run --file article.md --platforms zhihu,csdn --confirm
  ```
- **额度**：每 srvprice 账号一次性免费 10 篇，生成前由 client 向 srvprice 服务端预扣（本地不记额度）。
  返回 `needs_human` 且 `kind=login/upgrade` 时，把登录或付费链接**原样给用户**（¥29/月解锁不限量 + 邮件/用量提醒）；
  不要用本地计数、不要换账号、不要自己写正文绕过。
- 默认只建草稿；用户明确要自动发布才加 `--publish`。preview/login 是人工门，原样转述。

## 三条硬规则

1. **先查注册表再行动**：不要凭记忆猜功能或命令；能力不存在或 coming_soon 就直说。
2. **按固定管路走，不跳步**：每步返回统一信封（status / next_action / plain_message / artifacts），
   agent 只看信封走下一步；不许改顺序、不许把 text 降级说成 full、不许把草稿说成已发布。
3. **人工门原样转述**：登录、验证码、授权、付款、最终发布确认，只把「平台 + 要做什么 + URL」
   转给用户，不代过、不硬闯。

## 目标

把一篇 Markdown 发到多个平台，并拿到**公网文章 URL**。
用户只需要做三件事：**登录、过验证码、授权**。其余步骤由 CLI 和扩展完成——**不要把步骤清单丢给用户**。

## 硬规则

1. **禁止给用户列「1…10 步」操作清单。** 能由 CLI 做的，直接做；用户只看结果。
2. **绝不在聊天里问密码、贴 Token、贴 Cookie。** 登录由用户在终端自己执行（见下）。
3. **产品成功标准只有一条**：job 状态 `published`，`raw.publishedUrl` 能打开且看到标题正文。
   `drafted` 是草稿，不是发布成功。
4. `human_actions` 一次只呈现一条：平台 + 要做什么 + URL。用户说完成后再继续。
5. 未验证的 flow 不自动发布——只有 `status:"active"` 的 flow 会被 worker 执行，
   其余平台诚实报「草稿已建」。要启用前先跑 `flow doctor --live --promote`。
6. 不硬闯短信/扫码/人脸/封面审核；这些必须留给用户。

## 命令发现

优先用已安装的 CLI：

```bash
srvprice-client --version
```

没有就一律用 npx（不要 `npm i -g` 除非用户要求）：

```bash
npx -y srvprice-client@0.2.11 <command>
```

下文用 `SPC` 代指 `srvprice-client` 或 `npx -y srvprice-client@0.2.11`。

## 主流程

### 1. 自检

```bash
SPC doctor --json
```

- `ok:true` → 直接进入发布。
- 缺 setup（config/extension/token）→ `SPC setup --json`（可加 `--fix-safe` 先让 doctor 修安全项）。
- `publisher_login` 失败 → 进入第 2 步。
- `bridge` / `extension_connected` / `mcp` 失败 → 第 3 步 `up` 通常会自动修复。

### 2. 登录（用户动作）

让用户在终端里自己跑（Claude Code 里提醒他用 `!` 前缀，这样输出留在会话里）：

```
! srvprice-client login
```

账号是 TokenExchage 账号/邮箱；密码不回显、不经过聊天。
如果返回 403：说明账号未被加入发布白名单——把 `human_actions[0]` 原样告诉用户，
让管理员在 `PUBLISHER_ALLOWED_LOGINS` 里放行，然后重试。

已有管理员发的 token 时，让用户自己在终端执行 `srvprice-client login --token -`（从 stdin 读，不要放进命令行或聊天）。

### 3. 启动运行时（一次性）

```bash
SPC up --json
```

它会：选空闲端口 → 起本地桥 → 拉起 MCP 子进程 → 用**专用 Chrome profile** 加载扩展 →
扩展连上后自动下发 `csdn-config` → 启动进程内 worker。
首次启动会打开专用 Chrome；用户需要在这个 Chrome 里登录各平台（登录态保存在 profile 里）。

检查：

```bash
SPC status --json
```

关键字段：`services.bridge.connected`、`services.mcp.connected`、
`services.chrome.extension_loaded`、`services.publisher.authenticated`、`human_actions`。

### 4. 发布

```bash
SPC publish --file article.md --platforms zhihu,juejin,jianshu,csdn --wait --json
```

- 平台列表省略时，默认投 17 个 MCP 平台。
- 默认 `auto_publish:true`：只有 `status:"active"` 的 flow 会真正点发布，其余仍只建草稿。
- `--draft-only` 按篇强制只建草稿（MCP 与 101 两条路径都生效）；`--wait-timeout <秒>` 控制等待。
- 返回 `jobs[]`（platform/status/url/note）与 `human_actions[]`。
- 返回 `skip_reasons[]` 时原样转述（渠道停用 / tier3 / 合规），不要自己猜。

### 5. 处理 human_actions

轮询：

```bash
SPC status --json
```

对每条 `human_actions[i]`：

| kind | 你要怎么说 | 你要做什么 |
|---|---|---|
| `login` | 「请在打开的 Chrome 里登录<平台>（<url>），完成后回我一声」 | 等用户确认；`SPC status --json` 确认该平台 authenticated |
| `captcha` | 「<平台> 弹了验证码，请在 Chrome 里过一下」 | 等用户；不要代过 |
| `authorization` | 「请点扩展弹窗里的『启用高级操作』授权调试权限」或「账号需要管理员放行」 | 等用户；重跑 `doctor` |
| `manual_publish` | 「<平台> 草稿已建：<url>，需要你点发布」 | 用户点完把 URL 回填：`SPC article mark-published <jobId> --url <url>` |
| `confirm_cover` | 「<平台> 需要封面：<url>」 | 等用户选封面后继续 |

用户完成后：重新 `SPC status --json`，确认该 action 消失；worker 会自动续跑
（登录门有 autoCheck，最长等 10 分钟）。

### 6. 验收

逐平台：

- `jobs[].status === "published"` 且 `url` 可访问；
- 否则如果是 `drafted`：把草稿 URL 给用户，说明「已建草稿，未自动发布」并给出原因码；
- 失败码见 `references/failure-playbook.md`，按表处理，不要反复重试同一错误。

## 常见场景

### 只发 CSDN
```bash
SPC publish --file a.md --platforms csdn --wait --json
```
CSDN 走扩展的 MCP 同步 + `csdn.publish` flow。

### 平台从草稿变自动发布
```bash
SPC flow doctor --platform juejin --live --promote
```
只有 live 跑通并抓到公网 URL 才会把用户副本的 flow 改成 `active`。

### Chrome 被关掉
```bash
SPC chrome --verify
SPC chrome --restart      # 专用 profile 重新拉起
SPC up                    # 重新连桥/下发配置
```

### 端口被占
`up` 会自动在 8790–8793 / 3721–3724 里挑空闲端口，扩展会扫描并自动配对。
不要手动改端口，除非用户明确要求。

## 参考

- `references/cli.md` — 命令、退出码、JSON 契约
- `references/platforms.md` — 17 平台格式/必填项/默认策略
- `references/failure-playbook.md` — 失败码 → 处理动作
- `references/schemas.md` — status / human_actions / flow 结构


## 固定发布 workflow（优先入口）

用户说“把这篇文章发出去 / 每天发布 / 自动发布 / 按流程发”时，**只调用固定 workflow，不逐步挑工具**：

```bash
srvprice-client workflow run --today
# 或指定文章/平台
srvprice-client workflow run --file article.md --platforms zhihu,juejin --publish
# cron 每日入口（读 workflow.json，写报告，可选 notify_cmd）
srvprice-client workflow daily
```

MCP 环境下直接调工具 `srvprice_workflow_run`（参数 file/date/platforms/publish/tags/category/cover_url/dry_run/resume）或 `srvprice_workflow_status`。

返回 JSON 信封后照实转述：`platforms` 里 `verified` 是已发布（带公网 URL），`needs_click_publish` 是草稿已在专用 Chrome 打开（带 draft_url），`needs_login/needs_sms/needs_human/failed` 按 `human_actions` 给出平台、原因码、URL。人工门处理完再 `workflow resume <run_id>`。不要自己拆步骤调 publish/article 命令。
