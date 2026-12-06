# freemodel extension 第一期（alli 控制台）

状态：**完成**（2026-12-02）。范围：终端用户在 **alli.website/console** 取 freemodel key + base URL，并复制到剪贴板。不做自动写配置、不做下单。

## 用户流程

1. 浏览器已登录 alli 控制台（`33484163@qq.com` 等）；
2. 运行命令，extension 打开 `Access → API Keys` 页；
3. 从 localStorage 读取 `fm_portal_key`（形如 `sk-fm-...`）；
4. 用 `GET https://alli.website/v1/models` 校验 key；
5. 把 `BASE_URL` + `API_KEY` 复制到剪贴板（key 不打印明文）。

## 命令

```bash
cd C:/project/srvprice-client

# 只显示掩码 + base URL + 模型数
SRVPRICE_CLIENT_PORT=8791 node bin/srvprice-client.js freemodel key

# 复制 BASE_URL + API_KEY 到剪贴板
SRVPRICE_CLIENT_PORT=8791 node bin/srvprice-client.js freemodel copy

# 校验 key（不复制）
SRVPRICE_CLIENT_PORT=8791 node bin/srvprice-client.js freemodel status

# 保留打开的 alli 标签页
... freemodel copy --keep-tab
```

输出示例：

```json
{
  "ok": true,
  "copied": true,
  "base_url": "https://alli.website/v1",
  "api_key_masked": "sk-fm-****e33e",
  "models": 229,
  "status": 200
}
```

## Flow

- `flows/freemodel.alli.key.json`（active）：打开 Access→API Keys，登录门，`local_storage` 读取存储键名（不返回值）。
- 实际取 key/复制由 `lib/freemodel.js` 的 `captureKey()` + `copyText()` 完成。

## 安全

- key 只在进程内存中，**不打印完整值、不写日志、不落盘**。
- 复制到剪贴板是用户显式执行 `freemodel copy` 的结果。
- 代码/flow/扩展里不写死任何 `sk-fm-...`；测试会扫描。

## 下一期

- tokenexchage.com（国内站）同一套命令，按站点参数区分。
- 可选：自动写 Claude Code `settings.json` 或 freemodel MCP 配置。
- 内部路由/切模型：接 `/v1/models` 与网关 `/agent/models`、`/agent/recommend`。
