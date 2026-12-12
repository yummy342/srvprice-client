# 推荐配置（服务端签名下发）

依据：`C:/Users/zhaowei/Downloads/recommendation-invite-complete-20261212.md` §五。

## 原则

- 平台服务端是唯一来源；本机 `invite-links.json` 只是开发缓存。
- 只下发公开归因信息（邀请链接/邀请码/官方回退链接）；**不得**含 CPS key、API key、cookie、token、密码。
- 推荐入口必须用户可见、用户主动点击；不得在 API 调用、模型领取、后台同步、安装过程中静默访问。
- 配置取不到/过期/验签失败 → 回退官方入口，不阻断领取/比价/购买。
- 版本化：客户端只接受不比缓存旧的版本；单条可立即停用。
- 排序隔离：`ranking_weight` 恒为 0；有/无推荐链接不得改变比价名次。

## 线上端点

```
https://www.srvprice.com/invite-config.json
```

Envelope：

```json
{ "v": 1, "version": 2026121201, "generated_at": "...", "key_id": "invite-2026-12",
  "payload_b64": "<配置 JSON 原始字节 base64>", "sig_b64": "<Ed25519 签名 base64>" }
```

签名覆盖 `payload_b64` 解码后的**原始字节**。验签公钥内置在 `lib/referralconfig.js`
（`PUBLIC_KEY_PEM`）；私钥在平台 vault：`INVITE_CONFIG_SIGN_KEY`（Ed25519 PKCS8 PEM）。

## 发布流程

1. 编辑配置 payload（字段见台账 §五：id/vendor/product_line/program/status/url/invite_code/
   official_fallback_url/valid_from/valid_until/rules_checked_at/rules_source/display_label/
   requires_user_click/ranking_weight）。
2. 签名（私钥只在 vault 子进程里）：
   ```bash
   node C:/project/srv-vault/srv-vault-bundle/vault-cli.js run INVITE_CONFIG_SIGN_KEY \
     "node tools/referral-sign.js --in <payload.json> --out invite-config.json"
   ```
   签名工具会拒绝：疑似凭据字符串、非 https URL、active 条目缺 url/invite_code 或缺
   rules_checked_at、`requires_user_click !== true`、`ranking_weight !== 0`。
3. 上传到 165：`/opt/srvprice/web/invite-config.json`（nginx 有精确 alias，`no-store`）。
4. 客户端验签成功后写缓存 `<appDir>/referral-config-cache.json`。

## 客户端命令

```bash
srvprice-client referral list [--offline] [--url U]   # 验签并列出条目（不可用的给官方回退）
srvprice-client referral open <id> [--yes]            # 打印入口；--yes 才由命令打开浏览器
```

`referral open` 是唯一会打开浏览器的路径，且必须用户显式执行；其它流程不会访问推荐链接。

## 状态值

`active` 可用；`paused` / `expired` / `unverified` 不可用，展示官方入口。active 必须同时具备
url 或 invite_code、`rules_checked_at`。
