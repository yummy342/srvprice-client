# 平台 CLI 集成包

原则：**有官方 CLI 的平台优先 CLI**（鉴权、Key 管理、模型/额度/用量、脚本化），扩展只做 CLI 覆盖不到的事（免费额度领取、纯网页控制台、无 CLI 平台的 Key 抓取）。

## 清单与安装

- 清单：`data/platform-clis.json`（36 平台，id 唯一）
- 安装器：`tools/install-platform-clis.js`

```bash
node bin/srvprice-client.js platforms clis                    # 列表 + 本机是否已装
node bin/srvprice-client.js platforms clis install --dry-run  # 预演
node bin/srvprice-client.js platforms clis install            # 安装缺失的 npm/pip CLI
node bin/srvprice-client.js platforms clis install --scripts  # 额外允许官方二进制安装脚本
node bin/srvprice-client.js platforms clis install --only novita,silicon
```

PowerShell 包装：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/install-platform-clis.ps1 [-DryRun] [-Scripts] [-Only novita,silicon]
```

便携包安装时可加 `-InstallPlatformClis`：

```powershell
powershell -ExecutionPolicy Bypass -File portable\scripts\install.ps1 -NodeId node-b -AccountIds acc1 -InstallPlatformClis
```

## 本机安装结果（2026-12-04）

已装并验证版本（19 个可用）：`qianfan`、`aliyun`/`bl`、`arkcli`、`thcli`、`chelper`、`mmx`、`stepfun`、`mimo`、`xfyun`、`vibe`、`novita`、`si`、`tg`、`claude`、`openai`、`ori`、`aihubmix`、`qiniu-helper`、`kimi`。

- **Kimi**：npm 包要求 Node ≥22.19；安装器在低版本 Node 下自动把 shim 指向 `npx node@22`（已验证 2.9.0）。
- **OpenRouter `ori`**：官方脚本装到 `~/.local/bin/ori.exe`（已装，用户 PATH 已更新）。
- **AIHubmix `aihubmix`**：官方脚本装到 `%LOCALAPPDATA%\aihubmix\bin`（已装，用户 PATH 已更新）。
- **七牛**：`@latekin/coding-helper` 装到独立前缀并包装为 `qiniu-helper`，避免与智谱 `coding-helper` 冲突。
- **Cohere `co`**：官方 CLI 仅 macOS/Linux；Windows 无二进制、无 WSL、SDK 不带 CLI → 本机不可用。需要 WSL/其他系统，或 `curl --proto '=https' --tlsv1.2 -sSf https://raw.githubusercontent.com/cohere-ai/co/main/install.sh | sh`。

## 扩展侧：UI-only 展示

扩展新增「平台与 CLI 一览」页（`extension/platforms.html`，扩展 v0.1.79），入口：

- 扩展弹窗「平台与 CLI → 打开平台一览」
- 扩展详情页「扩展程序选项」（`options_ui`）

原则与边界：

- **只展示与复制命令，不执行任何命令**；不探测本机 CLI 是否安装（扩展无法可靠探测，也不应为此引权限）。
- 有官方 CLI 的平台显示命令 / 一键安装命令 / 校验命令与备注；安装状态以 `srvprice-client platforms clis` 为准。
- 无官方 CLI 的平台标明「仅网页」，只提供 Key / 控制台、免费额度、价格页链接——扩展只做领取与网页控制台。
- 数据由 `tools/build-extension-platforms.js` 从 `data/platform-capabilities.json` 生成到 `extension/platform-data.js`；改能力表后重跑该工具（`portable/scripts/pack.ps1` 打包前会自动重跑）。
- 页面脚本全部为本地文件，无内联脚本/事件（MV3 CSP）；测试 `test/extension-platforms.test.js` 同时校验数据无漂移与 UI-only 边界。

## 官方 CLI（优先）

| 平台 | 命令 | 安装 | 备注 |
|---|---|---|---|
| 百度千帆 | `qianfan` | npm `@baiducloud/qianfan-cli` | OAuth + skill |
| 阿里云 | `aliyun` / `bl` | 阿里云 CLI / `bailian-cli` | 百炼可用 bl |
| 火山方舟 | `arkcli` | npm `@volcengine/ark-cli` | |
| 腾讯 TokenHub | `thcli` | npm `tencent-tokenhub-cli` | 另有 tccli |
| Kimi | `kimi` | npm `@moonshot-ai/kimi-code` | 包要求 Node ≥22.19 |
| 智谱 | `chelper` | npm `@z_ai/coding-helper` | ZCode 为重型终端 Agent |
| MiniMax | `mmx` | npm `mmx-cli` | 另有 mcode |
| 阶跃 | `stepfun` | npm `@stepfun-ai/cli` | 另有 platform-cli / step |
| 小米 MiMo | `mimo` | npm `@mimo-ai/cli` | |
| 讯飞 | `xfyun` | npm `@xfyun/cli` | console login + maas |
| Claude | `claude` | npm `@anthropic-ai/claude-code` | |
| OpenAI | `openai` / `codex` | pip `openai` / npm codex | |
| Mistral | `vibe` | pip `mistral-vibe` | Python 3.12+ |
| Cohere | `co` | 官方 install.sh | macOS/Linux |
| Novita | `novita` | npm `novita-sandbox-cli` | Sandbox CLI |
| 硅基流动 | `si` | npm `@siliconflow/si-cli` | |
| Together | `tg` | pip `together[cli]` | 推荐 uv |
| OpenRouter | `ori` | 官方 install.ps1 | Ori |
| AIHubmix | `aihubmix` | 官方 install.ps1 | Manage Key `fd***` |
| 七牛 | `coding-helper` | `npx @latekin/coding-helper` | 配置 AI 端点 |

## 无官方 CLI（继续用扩展/控制台）

Agnes、DeepSeek、DMX、Poixe、ModelVerse/星图、API2D、UUAPI、老张、安品、DawCode、Neko、智惠、深算、聚浪、DeepInfra、MXAPI。

## 安全

- 默认只装 npm/pip；二进制/远程安装脚本必须显式 `--scripts`。
- 各 CLI 自己的登录态/凭据由其本地配置管理；不要把 Key 写进我们的清单或日志。
- `aihubmix keys get/token` 等会返回真实 Key，按敏感命令对待。
