# extension 第一期 · 模型线（二转 P0）

状态：**完成并固化**（2026-12-02）。范围是二转/聚合 P0 7 家的「打开控制台 → 登录门 → 定位 Key / 邀请入口」，不做自动下单、不保存 key 明文。

- 扩展版本：**0.1.78**（`extension/manifest.json`）
- 可移植包：`srvprice-node.zip`（由 `portable/scripts/pack.ps1` 生成，含 extension/flows）
- **推荐码不入库**：flow 里只保留平台通用入口；邀请链接/码由调用方运行时提供。`model.poixe.invite` 的 entry 是 `https://poixe.com/affiliate`，不含邀请码。

## 首次打开：运行时邀请链接

目标流程：**用户第一次打开某厂商 → extension 自动打开运营方配置的邀请链接 → 用户从该链接注册/登录 → 之后走普通 Key 页。**

运行时配置（不进代码、不进 zip）：

- 位置：`%LOCALAPPDATA%\srvprice-client\invite-links.json`，或环境变量 `SRVPRICE_INVITE_CONFIG` 指定路径
- 结构：

```json
{
  "version": 1,
  "vendors": {
    "poixe": { "invite_url": "https://...", "invite_code": "..." },
    "silicon": { "invite_url": "https://...", "invite_code": "..." }
  }
}
```

- 首次打开跑 `<vendor>.onboard`，例如：

```bash
node bin/srvprice-client.js flow run model.poixe.onboard --execute
```

- 注册/登录完成后的日常操作再跑 `<vendor>.key`（如 `model.poixe.key`）。
- 配置缺失时 flow 会明确报 `未配置邀请链接：请在 <path> 写入 vendors.<vendor>.invite_url`。
- 注意：新用户归因最稳；已注册老用户点邀请链接不一定能重新绑定。

## 交付物

| 类型 | 位置 |
|---|---|
| flow 库 | `flows/model.*.json`（9 条） |
| 流程校验/执行 | `lib/flows.js`、`bin/srvprice-client.js flow run` |
| 浏览器扩展 | `extension/`（open/navigate、dom_click、extract_invite、page_diag、page_fetch、frames_text/perf 等） |
| 回归测试 | `test/model-flows.test.js` |
| 二转平台清单 | `work/srvprice/data/secondary-platforms.json`（工作区） |
| 校准记录 | `work/srvprice/data/platform-calibration-20261202.json`（工作区） |

## Flow 状态

**active（已实跑通过）**
- `model.qiniu.key` — 七牛 API Key 页
- `model.silicon.invite` — 硅基推荐官页（extract_invite）
- `model.silicon.key` — 硅基 API 密钥页
- `model.dmx.key` — DMX API 令牌页
- `model.novita.key` — Novita Key Management（verify 超时 35s）

**draft（入口保留，受环境/登录阻塞）**
- `model.poixe.invite` — Poixe 流量主页；邀请链接由调用方运行时提供，不写入仓库
- `model.poixe.key` — Poixe `/token` 页面空白
- `model.aihubmix.key` — AIHubmix DNS 污染，需代理
- `model.modelverse.key` — ModelVerse 账号疑似未开通 BYOK/API Key 权限

## 用法

```bash
cd C:/project/srvprice-client

# 校验全部流程
node bin/srvprice-client.js flows

# 只看计划，不执行
node bin/srvprice-client.js flow run model.qiniu.key --dry-run

# 实跑（需要本地 bridge 已连接扩展）
SRVPRICE_CLIENT_PORT=8791 node bin/srvprice-client.js flow run model.qiniu.key --execute
```

## 安全约束

1. 任何 flow 都不回传 key 明文；key 只经 `keyguard` / `capture_*` 进 vault。
2. 登录、验证码、人脸、付款一律停在人工门（`login_wall` / `human`）。
3. 邀请码/链接只记录 `extract_invite` 的结果，不自动发给第三方。
4. 测试会检查 flow 里没有 `sk-...` 明文。

## 回归

```bash
npm test   # 含 test/model-flows.test.js
```

## 官方直营（2026-12-07 已录制）

- `model.dashscope.key` **v2 active**：百炼 API-KEY 页（登录后跳 `/cn-beijing/model/settings/api-key`），verify `创建API-KEY|默认业务空间|主账号`。
- `model.volcengine.key` **v2 active**：方舟 API Key 管理页，verify `创建 API Key|生效中`。
- 两条均已在真实登录态下 `flow run --execute` 通过；**不自动点创建**（新 key 只显示一次，创建/复制属于敏感人工步骤）。

## 下一期

- 修 AIHubmix 代理 / ModelVerse 权限后把两条 draft 转 active。
- 补 Poixe `/token` 的登录后页面定位。
