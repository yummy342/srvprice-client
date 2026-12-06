# 软件发布（P1）

把一次发版分发到 **GitHub Releases + npm（GitHub Actions OIDC）+ 企业微信 + 飞书**，并留下发布台账。
默认 dry-run，必须显式 `--yes` 才会产生远端副作用。

> 适用：包/项目在 GitHub 仓库里；npm 发布走该仓库的 GitHub Actions。
> 不在 GitHub 上的项目，P1 只能发 GitHub Release 与群通知，npm 暂不支持。

## 1. 前置准备（一次）

### 1.1 GitHub OAuth App（Device Flow）
在账号 **33484163@qq.com** 下创建：
- Settings → Developer settings → OAuth Apps → New OAuth App
- 勾选 **Enable Device Flow**
- 只需要 `client_id`（公开），不需要 client_secret
- 把 client_id 写进 `release.json` 的 `oauth.client_id`，或设置 `SRVPRICE_GITHUB_CLIENT_ID`

### 1.2 仓库
- 本机目录需要是 GitHub 仓库的一个 checkout（能 push）；当前源码目录若不是 git 仓库，请先 `git clone` 或 `git init` + remote。
- Actions 已启用；默认分支存在。
- `package.json.repository` 指向同一个仓库（npm OIDC 校验用）。

### 1.3 企业微信群机器人
目标群 → 群设置 → 群机器人 → 添加 → 复制 Webhook：
`https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...`

### 1.4 飞书应用机器人
1. 飞书开放平台 → 创建自建应用 → 开启「机器人」能力。
2. 申请权限：`im:message`、`im:message:send_as_bot`、`im:chat:readonly`、`im:resource`（按平台实际名称勾选并发布）。
3. 发布应用，把机器人拉进目标群。
4. 记下 `app_id` / `app_secret`；之后用 `release channels discover --feishu` 选 `chat_id`。

### 1.5 npm 首次发布 + trusted publisher
1. 包必须先在 npm 上存在；第一次发布用交互式 2FA：
   ```bash
   cd <包目录>
   npm login
   npm publish --access public
   ```
2. 配置 trusted publisher（npm CLI ≥ 11.15，Node ≥ 22.14）：
   ```bash
   npm trust github --file=release.yml --repository=<owner/repo> --allow-publish
   ```
   或 npmjs.com → 包 → Settings → Trusted publishing。
   `repo`、workflow 文件名、environment 必须与 workflow 精确一致。
3. 确认 `package.json.repository` 与 workflow 仓库一致；workflow 必须在默认分支。
4. **不要**设置 `NPM_TOKEN` / `NODE_AUTH_TOKEN`；OIDC 不需要。

## 2. 配置 `release.json`

```json
{
  "schema_version": "release/v1",
  "repo": "owner/name",
  "artifact": { "path": "dist/app.zip", "name": "app-{version}.zip" },
  "github": { "tag_prefix": "v", "target": "main", "draft": false, "prerelease": false, "generate_release_notes": true },
  "npm": { "enabled": true, "package": "app", "workflow": ".github/workflows/release.yml", "ref": "main", "dist_tag": "latest", "working_directory": "." },
  "channels": { "wecom": { "enabled": true }, "feishu": { "enabled": true, "chat_id": "" } },
  "oauth": { "client_id": "<GitHub OAuth App client_id>", "scopes": "repo" },
  "policy": { "dry_run": true, "require_approval": true, "announce_on_partial": false }
}
```

可先生成：
```bash
srvprice-client release setup --repo owner/name --artifact dist/app.zip --github-client-id <ID> --write
```

## 3. 绑定凭据

```bash
# GitHub Device Flow：CLI 打印代码，浏览器打开后输入
srvprice-client release login

# 扩展弹窗 →「软件发布」→ 打开发布设置，粘贴企业微信 webhook / 飞书 app_id+secret
# 或直接调用桥（扩展页面就是这么做的）：
#   POST http://127.0.0.1:<bridge_port>/release-capture
```

凭据只写入本机 vault：
- `GITHUB_RELEASE_TOKEN`
- `WECOM_RELEASE_WEBHOOK_URL`
- `FEISHU_RELEASE_APP_ID` / `FEISHU_RELEASE_APP_SECRET` / `FEISHU_RELEASE_CHAT_ID`

## 4. 发布

```bash
# 预检（只读，不写台账）
srvprice-client release plan --version 1.2.0

# dry-run：无 --yes 时输出计划并退出 7
srvprice-client release publish --version 1.2.0 --artifact dist/app.zip

# 正式执行
srvprice-client release publish --version 1.2.0 --artifact dist/app.zip \
  --notes-file CHANGELOG.md --yes

# 只发部分通道 / 跳过
srvprice-client release publish ... --only github,wecom
srvprice-client release publish ... --skip feishu

# 状态与台账
srvprice-client release status --verify
srvprice-client release ledger --limit 20
```

执行顺序：GitHub Release（含资产）→ npm workflow（若启用）→ 企业微信/飞书公告（核心步骤失败则不公告，除非 `--announce-on-partial`）。

## 5. npm via GitHub Actions

```bash
# 生成 workflow（提交并推送到默认分支）
srvprice-client release npm workflow --write
srvprice-client release npm workflow --check   # 漂移检查

# 触发 + 等待 + 校验 registry
srvprice-client release npm dispatch --version 1.2.0 --yes
srvprice-client release npm verify --version 1.2.0

# 首次发布 / trusted publisher 指引
srvprice-client release npm bootstrap
```

workflow 由工具生成，含：
- `permissions: id-token: write`
- `npm publish --provenance`（无任何 NPM token）
- `working-directory` 按 `release.json` 配置

## 6. 通道测试

```bash
srvprice-client release channels discover --feishu --name 发布
srvprice-client release channels test --channel wecom --yes
srvprice-client release channels test --channel feishu --yes
```

## 7. 安全模型

- 密钥只在 vault / 子进程 env；不进 argv、日志、台账、扩展 storage。
- 发布动作默认 dry-run；`--yes` 才执行；产物 hash 在批准后复核，变化则拒绝。
- 幂等：GitHub 按 tag 复用、资产按名称+大小+sha256 跳过；npm 先查 registry；飞书用 `uuid` 去重。
- GitHub 资产 ≤2 GiB、每 release ≤1000；企业微信文件 ≤20MB；飞书文件 ≤30MB（以实际接口为准）。
- 限流：企业微信 20 条/分钟；飞书 100 次/分钟、5 次/秒；GitHub 认证请求 5000/小时。

## 8. 退出码

| 码 | 含义 |
|---|---|
| 0 | 成功 / dry-run 计划 |
| 2 | 用法/配置错误 |
| 4 | 本地前置失败（缺 package.json/artifact/版本不一致等） |
| 5 | 远端或校验失败 |
| 6 | 凭据/vault/桥不可用 |
| 7 | 需要人工确认（未加 `--yes`） |

## 9. 排障

| 现象 | 处理 |
|---|---|
| `release login` 401 / 过期 | 重新 `release login`；确认 OAuth App 已启用 Device Flow |
| GitHub 422 already_exists | 工具会按 tag 回查复用；若资产冲突用 `--replace-assets` |
| npm workflow 404 | workflow 还没推送到默认分支；先提交并 push |
| npm run 失败 | `release status --verify` 看 run URL/jobs；确认 trusted publisher 字段一致 |
| 企业微信 93000 | webhook key 无效，重新粘贴 |
| 企业微信 45009 | 触发限流，稍后重试 |
| 飞书 230001/230002 | bot 不在群 / chat_id 不对 / 权限未发布 |
| 飞书 234006 | 文件超限，改用链接或调低大文件 |
| 产物在批准后变化 | 重新 `release plan` + `publish` |

台账位置：`%LOCALAPPDATA%\srvprice-client\releases.json`（最近 200 条）。
