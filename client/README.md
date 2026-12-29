# srvprice client

不只是比价。装完运行 `srvprice-client`，30 秒内看到这台客户端能帮你做什么：

- **服务器 / 云主机**：按配置和三年总成本比价、选型、看优惠
- **大模型 / API**：推荐模型、找免费额度、领取并管理 API key
- **域名 / 邮箱**：域名各渠道首年与续费比价
- **建站**：建站流程、模板与上线前检查
- **营销发布**：写推广稿、配图、发到你自己的平台账号，并回抓验证

```bash
npm i -g srvprice-client@latest
srvprice-client                       # 能力地图（不是 help）
srvprice-client capabilities --json   # 给 agent 看的稳定契约
```

> 命令名是 `srvprice-client`。`srvprice` 是另一个服务器 CLI（`srvprice` / `sp`），
> 为避免遮蔽它，本包不注册 `srvprice` 别名。

给 agent 接入（Claude Code / Codex / WorkBuddy）：

```bash
srvprice-client init          # 安装 SKILL，探测本机 agent
srvprice-client init --yes    # 经确认后连 MCP 配置一起写
srvprice-client mcp serve     # MCP 工具：srvprice_capabilities / srvprice_marketing_publish ...
```

之后的用法就是说话：「帮我把这个产品推广一下」「选一台 2C4G 的服务器」「领一下免费额度」。
agent 通过能力注册表路由到固定管路；登录、验证码、授权、付款、最终发布确认始终由你本人完成。

### 营销发布管路（beta）

```bash
# 新建文稿：由生成管路产稿（Easel/生成后端），agent 不能自己写正文
srvprice-client marketing run --new --product "产品" --audience "读者" \
  --platforms zhihu,csdn --confirm

# 发布已有内容：显式给 Markdown
srvprice-client marketing run --file article.md --platforms zhihu,csdn --confirm
```

固定 9 步：intake → facts → draft → assets → preview → login → submit → verify → report。
每步落盘到 `%LOCALAPPDATA%\srvprice-client\runs\<run_id>\`，中断后用
`srvprice-client marketing run --resume <run_id>` 从未完成的步骤续跑。

- `--new` 默认用**客户端内置写作器**：无需环境变量；它产出 `draft.manifest.json`（qid/模型/字数），没有清单直接失败，**不接受手写稿冒充**。
- 写作模型 key 未就绪时会停下并提示（登录 alli 或 `srvprice-client freemodel key`）。
- 高级用户/自建后端可用 `SRVPRICE_GENERATE_CMD` 接外部生成器（读 `MARKETING_PRODUCT/AUDIENCE/PLATFORMS`，写 `MARKETING_OUT` 和 `MARKETING_MANIFEST`）。
- 默认只建草稿；用户明确要自动发布时加 `--publish`。
- 没有封面/图片会显式记录“纯文本”，不会静默降级。
- `preview` 未确认会停下并给出 resume 命令；平台没登录/扩展没连会停在 login 人工门。

> 固定发布 workflow（状态机/账本/登录态探测）：见 [docs/workflow.md](docs/workflow.md)。

## 发布快速开始（0.2.11）

```bash
npm i -g srvprice-client@0.2.11     # 或直接 npx -y srvprice-client@0.2.11 <cmd>
srvprice-client setup && srvprice-client login   # login 在终端里输入账号密码
srvprice-client up
```

之后 Agent（Claude Code 的 `srv-publish` skill）只需要三条命令驱动发布：

```bash
srvprice-client status --json
srvprice-client publish --file article.md --wait --json
srvprice-client doctor --json
```

- `up` 会自动：选空闲端口 → 起本地桥 → 拉起 MCP → 用**专用 Chrome profile** 加载扩展 →
  下发 MCP 配置 → 启动 worker。用户只需在专用 Chrome 里登录平台。
- 用户只需要做三件事：**登录 / 过验证码 / 授权（扩展 debugger）**。
- `status --json` / `publish --json` 会给出 `human_actions[]`；skill 逐条处理，不会把步骤清单丢给用户。
- 包内自带 skill；`srvprice-client skill install` 安装到 `~/.claude/skills/srv-publish`
  （`--project` 装到当前项目）。

平台矩阵与自动发布等级见 `data/publish-matrix.json` 和
`skills/srv-publish/references/platforms.md`。只有通过
`srvprice-client flow doctor --platform X --live --promote` 实证过的 flow 才会自动点发布；
其余平台诚实返回草稿链接。

### 手动装扩展（`up` 启动失败时的兜底）

Chrome → 扩展管理 → 开发者模式 → 加载已解压的扩展程序 → 选
`%LOCALAPPDATA%\srvprice-client\extension`（或仓库内 `extension/`）。

---

## 第一期骨架（历史）

语音 + 网页控制客户端。规格见仓库内 `docs/spec-v1.1-20261120.md`（v1.1）。

第一期范围：**Muse 宿主 + 七家服务器只读查询 + 凭据引导 + 语音提醒 + 流程落盘**。
本仓库只搭骨架：桥、流程校验、只读查询、扩展骨架、语音降级、宿主接入说明；真正的浏览器执行与 vault 物化在后续版本补齐。

## 组成

```
bin/srvprice-client.js   本地客户端 CLI（start / list / flows / flow run / voice）
lib/config.js            路径、端口、桥 token（每次安装生成一次）
lib/bridge.js            127.0.0.1 WebSocket 桥：token + chrome-extension:// 来源校验
lib/inventory.js         只读查询 srvprice CLI（强制 SRVPRICE_READONLY=1）
lib/flows.js             流程加载 / 校验 / 计划 / 骨架执行器（人机门停下）
lib/voice.js             edge-tts 播报（SAPI 兜底）；只在 human/done/fail 出声
lib/recorder.js          麦克风录音（Python sounddevice + VAD）+ faster-whisper 转写（whisper.cpp 兜底）
lib/stt.js               whisper.cpp 音频文件 → 文本
lib/state.js             运行状态 + 事件日志（敏感字段脱敏）
lib/jxzcmd.js            `jxz` 子命令入口（建小站本机 client：配对/本机桥/任务/部署管路）
lib/jxz/                 jxz 引擎模块（state/api/client/bridge/bridgeclient/runner/actrunner/siteops/templatepkg）
jxz-pipelines/           建小站部署管路定义 / 模板包 / 部署脚本（不进 npm 包；客户版 zip 才带）
flows/                   机器可执行 steps 流程库（四家建只读账号，draft）
extension/               Chrome/Edge MV3 扩展骨架（状态回传 + 动作执行）
hosts/muse/SKILL.md      Muse 宿主接入说明（触发词 / 命令 / 语音 / 人机门）
```

## 快速开始

```bash
cd C:\project\srvprice-client
npm install                     # 只有 ws 一个依赖
pip install sounddevice faster-whisper   # 语音输入需要（可选）
node bin/srvprice-client.js start        # 打印配对页；加 --pair 自动打开
# → 配对页：http://127.0.0.1:8790/pair   （在浏览器打开即自动配对，不用手输 token）

node bin/srvprice-client.js list --json      # 七家只读资源
node bin/srvprice-client.js prices           # 网站周快照（优惠价，标出本周未复核的）
node bin/srvprice-client.js compare x.com    # 域名各渠道首年/续费比价
node bin/srvprice-client.js purchase list    # 可买套餐（30 条快照）
node bin/srvprice-client.js purchase show ali-ecs99
node bin/srvprice-client.js purchase open ali-ecs99 --yes   # 打开厂商官网（付款人工）
node bin/srvprice-client.js purchase done ali-ecs99         # 买完对差集，确认新机器进列表
node bin/srvprice-client.js flows            # 流程库校验
node bin/srvprice-client.js flow run volcengine.create_readonly_user --dry-run
node bin/selftest.js                         # 桥协议自测（另开一个终端；模拟扩展握手）
```

装扩展：Chrome/Edge → 扩展管理 → 开发者模式 → 加载已解压的扩展程序 → 选 `extension/`。
配对：扩展弹窗点「打开配对页」（或直接打开 `http://127.0.0.1:8790/pair`），页面会显示「✅ 配对成功」；
弹窗状态每 1.5 秒刷新，显示「● 已连接本地桥」即完成。**不需要复制 token**。

## 硬规则（与规格一致）

- **只读**：`list` 永远注入 `SRVPRICE_READONLY=1`；`host start/stop/reboot` 由 CLI 和厂商只读 AK 双保险拦住。
- **桥只绑 127.0.0.1**：token 每次安装生成；只接受 `chrome-extension://<id>` 来源。
- **状态回传白名单**：`{url, page, step_id, visible_text_hash}`；密钥/验证码/密码字段永不回传、不写日志。
- **人机门**：登录、短信码、滑块、最终确认必须停；骨架执行器遇到 `human` / `sensitive` 立即返回 `human_gate`。
- **语音**：只播报 `human` / `done` / `fail`；宿主有语音用宿主的，没有走系统 TTS，不自建 STT。
- **流程**：文本/可访问性树匹配，不用 CSS；每步必须有 `verify` + `fail_when`；找不到就停。

## 模型厂商（phase 3，BYOK，第一期骨架）

规格：`Downloads\srvprice-model-vendors-spec-20261120.md`（官方页直读，2026-11-20）。
目录：`data/model-vendors.json` —— **12 家已核实**（百炼、方舟、Kimi、智谱、DeepSeek、MiniMax、阶跃、混元、Gemini、Groq、OpenRouter、Mistral），**3 家 UNVERIFIED 只登记不接入**（百川、千帆、TokenHub）。

```bash
node bin/srvprice-client.js model vendors          # 已核实的 12 家
node bin/srvprice-client.js model vendors --all    # 含 UNVERIFIED（只登记）
node bin/srvprice-client.js model get --id volcengine-ark
SRVPRICE_MODEL_KEY=<key> node bin/srvprice-client.js model key set --id deepseek
node bin/srvprice-client.js model key status --id deepseek
```

硬规则：

- **key 只进 vault**（条目 `MODEL_<VENDOR>_KEY`，env 别名用厂商标准名）；key 只从 `SRVPRICE_MODEL_KEY` 或 stdin 读，**不接受命令行参数**；输出只显示前缀＋长度。
- 保存前先做最小验证（GET `{base_url}/models`），失败当场报错、不存坏 key。
- **不内置价格**：目录里没有价格字段，只维护接入事实；定价展示方式待定（规格 §8 #7）。
- 特殊形态已编码：百炼 `{WorkspaceId}.{region}` 模板（缺 WorkspaceId 不猜）、方舟三套地址按 key 类型选（Agent Plan 明确不支持 OpenAI 形态）、DeepSeek base_url 不带 `/v1`、MiniMax 不发 `temperature`/`top_p`。

### 模型线 extension 第一期（二转 P0）

见 `docs/model-extension-phase1.md`。扩展已到 **0.1.78**（含 `list_cards`、`net_start/net_dump` 等诊断动作），可移植包 `srvprice-node.zip`。`flows/model.*.json` 共 9 条：5 条 active（七牛 Key、硅基邀请/Key、DMX Key、Novita Key，已实跑），4 条 draft（Poixe 邀请/Key、AIHubmix、ModelVerse，受登录/网络/权限阻塞）。**推荐码不写入仓库**：首次打开跑 `<vendor>.onboard`，邀请链接从运行时配置 `%LOCALAPPDATA%\srvprice-client\invite-links.json`（或 `SRVPRICE_INVITE_CONFIG`）读取，配置不进 zip；示例见 `docs/invite-links.example.json`。回归：`npm test`（含 `test/model-flows.test.js`、`test/referrals.test.js`）。

### freemodel extension 第一期（alli 控制台）

见 `docs/freemodel-extension-phase1.md`。终端用户在 alli.website/console 取 `sk-fm-...` key + `https://alli.website/v1` base URL：

```bash
node bin/srvprice-client.js freemodel copy   # 复制 BASE_URL + API_KEY 到剪贴板（key 不打印）
node bin/srvprice-client.js freemodel key    # 只显示掩码 + 模型数
node bin/srvprice-client.js freemodel status # 只校验
```

key 只在内存中，不落盘、不进日志；flow：`flows/freemodel.alli.key.json`（active）。

### tokenexchage 市场（只读）

```bash
node bin/srvprice-client.js tokenexchage market listings   # 公开在售列表
node bin/srvprice-client.js tokenexchage market health     # 只读健康检查
node bin/srvprice-client.js tokenexchage market subs       # 我的租用（需登录）
node bin/srvprice-client.js tokenexchage market offerings  # 我的出租（需登录）
```

只读，不做 buy/deposit/settle；key 从浏览器 sessionStorage 读取，不打印。

### 平台能力沉淀（五项字段）

`data/platform-capabilities.json`（36 家）由 `tools/build-platform-capabilities.js` 从 model-vendors / free-quotas / flows + 二转定性数据生成，字段：key 位置、免费额度入口、Token Plan/套餐、邀请机制、价格口径（仅官方页链接 + 高/中/低）。

```bash
node bin/srvprice-client.js platforms list [--group official|relay]
node bin/srvprice-client.js platforms show --id <id>
node bin/srvprice-client.js platforms gaps
```

2026-12-04 缺口报告：`C:\Users\zhaowei\Downloads\platform-capabilities-gap-20261204.md`。

### 平台 CLI 集成包

有官方 CLI 的平台优先 CLI，扩展只做 CLI 覆盖不到的事。清单 `data/platform-clis.json` + 安装器 `tools/install-platform-clis.js`：

```bash
node bin/srvprice-client.js platforms clis                     # 列表 + 本机安装状态
node bin/srvprice-client.js platforms clis install --dry-run   # 预演
node bin/srvprice-client.js platforms clis install             # 安装缺失 npm/pip CLI
node bin/srvprice-client.js platforms clis install --scripts   # 允许官方二进制安装脚本
```

便携包安装可加 `-InstallPlatformClis`。详见 `docs/platform-clis.md`。

### 免费额度自动获取（优先批）

见 `docs/free-quota-phase1.md`。目录 `data/free-quotas.json`：

```bash
node bin/srvprice-client.js quota claim --all --dry-run
node bin/srvprice-client.js quota claim --vendor bailian
node bin/srvprice-client.js quota claim --vendor qiniu
node bin/srvprice-client.js quota models --vendor tokenhub --reuse   # 列出可勾选模型
node bin/srvprice-client.js quota models --vendor poixe              # free_models 清单
node bin/srvprice-client.js quota reminders --days 30                # 到期/领取倒计时提醒
```

登录/实名/验证码停人工门；只点配置里的领取按钮，不注册、不付款、不保存 key。首批 bailian 已记录免费额度，qiniu 邀请奖励判定企业账号不适用。

`free_models` 类型只盘点免费模型清单、不领取：硅基（模型广场 Free/限时免费，11 个）、AIHubmix（官方博客 `-free` ID，25 个）、Poixe（价格表 `free` 行，82 个，调用 ID 加 `:free`）、OpenRouter（公开 API `/api/v1/models`，15 个免费变体）、Agnes（`static_models`，文本/图像/视频核心模型无限期免费）、智谱（`static_models`，GLM-4.7-Flash / GLM-4.6V-Flash 免费）。清单随 `quota claim --all` 每日记录，并写入 canonical 的 `free_models/free_model_count` 字段。`quota reminders` 会输出 30 天内的到期/已过期额度（含 claimed + `validity_days` 倒计时），每日同步写入 `free-quota-reminders.json`。`--notify` 会推送邮件/IM；当前用阿里云企业邮箱 SMTP（`smtp.qiye.aliyun.com:465`，配置见 `docs/reminder-channel.md`）。

catalog 已覆盖宏观需求报告的全部免费平台（22 条）：新增千帆、讯飞、小米、Cohere、Mistral、API2D、Novita、ModelVerse（UCloud 星图）、DMX（research）、Claude（unsupported）。讯飞 10 亿 tokens 已领取（绑定 `srvprice-free` Key）；Cohere 已登录可用 free trial key；Novita 免费需绑卡领 $1 voucher，暂标 research。

TokenHub 领取全走 bridge：`quota claim --vendor tokenhub --all-models` 会点「领取」开弹窗，按语言/视觉/多模态/向量/语音分类逐个全选，统一提交「立即领取」，并用「已领资源 N/M」计数校验（已领过为 no-op）。实测已领 62/66；每日同步会补领新上架的免费模型。

七牛 **Conatus Free**（限时活动 2026-10-24—12-31）：`model=qiniu/conatus-free`，认证用户每日 1 亿 Token，单笔充值满 100 元升 10 亿；OpenAI Base `https://api.qnaigc.com/v1`，Anthropic Base `https://api.qnaigc.com`；仅活动额度，用完即停，不扣余额/资源包/积分。

## vault 物化（vault 是唯一真源）

厂商 CLI 的配置只是物化缓存，凭据**不经过客户端进程**：

```bash
node bin/srvprice-client.js vault-status --vendor baidu --profile muse-readonly-demo
node bin/srvprice-client.js vault-materialize --vendor baidu --profile muse-readonly-demo --region bj
node bin/srvprice-client.js vault-materialize --vendor volcengine --profile muse-readonly-test --region cn-beijing
node bin/srvprice-client.js vault-purge --vendor baidu     # 只给清理指引
```

- 条目约定：`<VENDOR>_<PROFILE大写/非字母数字转_>_AK` / `_SK`（如 `BAIDU_MUSE_READONLY_DEMO_AK`）
- 原理：`vault-cli run <AK,SK> "node lib/materialize-run.js <vendor> <profile> <region>"`
  —— 两个条目同时注入 env，helper 再用它们执行厂商 `configure set`；客户端只看到退出码
- 轮换：在 vault 更新条目后重跑 `vault-materialize` 即可
- 已验证：火山 `muse-readonly-test`、百度 `muse-readonly-demo`、阿里云 `muse-readonly-demo`、腾讯 `muse-readonly-demo2`
- **西部数码（无 CLI）**：物化=用 vault 注入的 `WEST_USERNAME` / `WEST_API_PASSWORD` 跑一次只读 `host list` 验证链路：
  `node bin/srvprice-client.js vault-materialize --vendor west`（返回 servers 数量）
- 通用：`vault-run --items A,B --cmd "<命令>"` 用 vault 注入的凭据执行任意命令

## 语音（edge-tts 播报 + Python 录音 + faster-whisper 转写）

- **播报**：`voice "<text>"` → edge-tts（本机已装 7.3.1；系统 SAPI 0 语音包，只作兜底）。edge-tts 旧版会 403，升级到最新即可。
- **采集（默认 Python）**：`tools/recorder_vad.py`（`pip install sounddevice`）抓默认麦克风。
  - 等开口（连续 2 块超阈值才算），说完静默 2 秒自动停；裁掉首尾静音；麦克风偏小时自动增益（最多 10 倍）。
  - 优点：整段录完一次性转写，**没有滑动窗口丢词问题**；调试时能直接看到峰值/底噪。
- **转写（默认 faster-whisper）**：CPU int8 `base` 模型 + 领域热词（服务器/两核/四核/内存/带宽/云服务器/便宜…），
  3–5 秒音频约 2–4 秒出结果（含模型加载）。模型缓存在 `~/tools/fw-models`，已缓存时强制离线，不联网。
- **兜底**：whisper.cpp（`~/tools/whisper-cpp/main.exe` + `ggml-base.bin`）；`--backend stream` 走 `stream.exe` 滑动窗口（旧路径）。

```bash
pip install sounddevice faster-whisper          # 一次性
node bin/srvprice-client.js listen --check      # 采集/转写后端、模型、设备
node bin/srvprice-client.js listen --devices    # 列麦克风（默认设备打 default）
node bin/srvprice-client.js listen --mic --text # 说一句话 → 文本
node bin/srvprice-client.js listen --mic --text --device 5 --debug   # 换麦克风 + 看快照/电平
node bin/srvprice-client.js listen --mic --text --model small        # 更准但慢一倍
node bin/srvprice-client.js listen --file <16k-mono.wav> --lang zh   # 现成音频（走 whisper.cpp）
```

- 配置：`%LOCALAPPDATA%\srvprice-client\stt.json`（非密钥）；`SRVPRICE_PYTHON` / `SRVPRICE_FW_MODEL` / `SRVPRICE_HOTWORDS` / `SRVPRICE_WHISPER_CLI|MODEL|STREAM` 可覆盖。
- 踩过的坑：
  - **stream.exe 的 `-sa` wav 不能用**：它把约 10 秒滑动窗口重复追加（实测 6 秒运行 = 30 秒音频），转写会幻听复读。
  - whisper.cpp `main.exe` 对短音频也要编码 30 秒窗口（实测 2.5 秒音频编码 5.2 秒），所以改用 faster-whisper。
  - 本机曾因**系统扬声器音量为 0**导致「放音给麦克风」的测试全部是静音，排查时先看音量。
  - 中文默认输出可能是繁体，`initial_prompt` 加「以下是简体中文普通话。」可固定简体。

## 命令

| 命令 | 说明 |
|---|---|
| `jxz <命令>` | 建小站本机 client（配对/本机桥/任务/部署管路；见下「jxz 子命令」） |
| `start [--port 8790]` | 起本地桥（常驻） |
| `status` | token / 端口 / 流程库概览 |
| `token [--show]` | 查看桥 token（默认打码） |
| `list [--provider X] [--json]` | 只读列出资源 |
| `flows` | 校验流程库，任何错误退出码 1 |
| `flow run <id> [--dry-run]` | 默认 dry-run 出计划；`--execute` 需要扩展已连接 |
| `voice "<text>"` | edge-tts 播报测试（`--check` 看语音栈） |
| `listen --mic [--text]` | 麦克风录音 + whisper 识别（说一句自动停） |
| `listen --devices` | 列麦克风 |
| `listen --file <wav>` | 现成音频文件 → 文本 |
| `release setup/login/plan/publish/status/ledger` | 软件发布：GitHub Release + npm(OIDC) + 企微/飞书；默认 dry-run，`--yes` 才执行 |
| `release npm workflow/dispatch/verify/bootstrap` | npm 经 GitHub Actions OIDC 发布与校验（无需 NPM token） |
| `release channels discover/test` | 企业微信/飞书通道发现与连通性测试 |

软件发布的前置条件与分步说明见 [`docs/release.md`](docs/release.md)。

## jxz 子命令（建小站本机 client）

原 `jxz-client` 已并入本包：`srvc jxz <命令>` 与 `jxz-client <命令>` 等价——同一后端契约（`/jxz/api/client/*`）、同一 state 目录（`%LOCALAPPDATA%\jxz-client`，既有配对直接可用）、同一本机桥默认端口 8790。浏览器扩展仍用独立的 jxz-bridge 扩展（源码在 jxz-client 仓库），不与 srvprice 扩展混用。

```bash
srvc jxz pair --code 123456 --api https://www.srvprice.com/jxz --port 8790
srvc jxz daemon                     # 本机桥 + 心跳/任务拉取（Ctrl+C 退出）
srvc jxz token                      # 在扩展弹窗里填：端口 + 这个 token
srvc jxz status                     # 连接态 / 扩展是否连上
srvc jxz doctor                     # 配对 / 后端 / 心跳 / 桥 / token 自检
srvc jxz tasks / actions / run <task_id> / rollback <task_id>
srvc jxz help                       # 全部命令
```

- **部署管路不进 npm 包**：`jxz-pipelines/`（10 条管路 JSON、`templates/` 18 套模板包、`scripts/` WP/Woo 部署脚本）不在 `package.json` 的 `files` 白名单里。npm 安装副本只带 `pair/daemon/token/status/doctor/tasks/ack/progress/report-*` 这些客户端能力；要跑 `srvc jxz run <task_id>` / `action-do`（feed 上传）/ `site-update` / `site-drill`，把 `jxz-pipelines/` 放到包根，或用环境变量 `JXZ_PIPELINES_DIR` / state 目录 `config.json` 的 `pipelines_dir` 指过去（客户版 zip 打包时带上 `jxz-pipelines/`）。
- **端口**：两边默认都是 8790；同一台机同时跑 `srvc start` 和 `srvc jxz daemon` 时用 `--port` 把其中一个挪开（jxz 侧另可用 `JXZ_CLIENT_PORT`）。
- **state 隔离**：jxz 侧用 `%LOCALAPPDATA%\jxz-client`（`JXZ_CLIENT_STATE_DIR` 可覆盖），与 srvprice 的 `%LOCALAPPDATA%\srvprice-client` 互不干扰。

## vault 同步（本机为主，43 只做服务器注入）

本机 `~/.srv` 是唯一真源；43 的远程 vault 作为服务器侧注入端，不做长期分叉。

```bash
node bin/srvprice-client.js vault sync status                          # 只读差量（比 sha256，不显示值）
node bin/srvprice-client.js vault sync push [--overwrite] [--yes]      # 本机 → 43；默认 dry-run
node bin/srvprice-client.js vault sync pull [--name X|--all] [--yes]   # 43 → 本机；显式触发
```

口径：

- **status**：按 secret 的 sha256 比对，只输出名称与状态，不输出值；`server` 类型（SSH 资料）不参与 env 哈希；空值/占位条目单独标 `local-empty`。
- **push**：只推 `only-local`；同名不同值默认**保留 43**，加 `--overwrite` 才用本机覆盖；加 `--yes` 前一律 dry-run。
- **pull**：走 `/api/vault/reveal`，服务端审计只记 name、不记值；默认只拉 `only-remote`。
- 401/403 时检查 `~/.srv/remote.json` 的 token（vault 写操作需要 admin）。
- 删除条目的约定：先删 43 再删本机，最后跑一次 `vault sync status` 确认归零。

## 测试

```bash
npm test
```

当前 188 个用例（2026-12-06 实测）；Linux/macOS 上 recorder 相关用例通过注入 `_spawn` 运行，不依赖本机存在 `stream.exe`。

覆盖：流程 schema / 真实密钥形状拦截 / 人机门停止 / 桥 token 与来源校验 / state 白名单 / exec 回包 / 只读环境变量注入 / 语音静默规则 / 录音快照解析 / 幻听过滤 / wav 头修补 / 静默自动停。

## 下一步（第二期）

- 扩展动作的真实控制台校准（flows 从 `draft` 升 `active`）
- 语音输入接入宿主对话循环（Muse 宿主语音验证；唤醒词/按住说话）
- `run_command` 受控执行器（凭据只经 stdin/env 注入）
- 购买 pipeline（选机 → 确认 → 付款 → 接进列表）
