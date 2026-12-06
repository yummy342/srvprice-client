# srvprice client · 浏览器扩展（v0.1.82）

MV3，Chrome / Edge 同一套。作用：把页面状态回传给本地客户端，并按 steps 执行浏览器动作。

**v0.1.82 起内置 CSDN 多平台同步助手**（原 `csdn-sync-extension 1.2.1` 的构建产物，放在
`dist/` 与 `assets/`，由 `background.js` 用 `importScripts()` 载入同一个 service worker）。
以后只需安装这一个扩展：原 CSDN 扩展可以停用/卸载。

## 安装

1. `chrome://extensions`（或 `edge://extensions`）→ 打开开发者模式
2. 加载已解压的扩展程序 → 选本目录
3. 先启动本地桥：`node bin/srvprice-client.js start --port 8791`（端口按节点配置，默认 8790）
4. 打开 `http://127.0.0.1:<实际端口>/pair` 完成配对（不用复制 token）
5. 弹窗里可打开「平台与 CLI」一览（UI-only，只展示/复制命令，不执行）

## CSDN 同步（内置）

首次使用：扩展弹窗 →「CSDN 多平台同步」→「打开 CSDN 设置与登录状态」→「配置连接与Token」，
服务地址保持 `ws://127.0.0.1:3721`，Token 填客户端 vault 里的 `CSDN_PUBLISH_MCP_TOKEN`，启用即可。
CSDN 同步模块自己连 `ws://127.0.0.1:3721`，与 srvprice 本地桥（8790/8791）互不影响。
如该模块加载失败，`background.js` 会打一条 warn，srvprice 主链路不受影响。

注意：8790 可能被其它程序（如 aiglade）占用；此时用 8791/8792 启动桥，
并在该端口打开 `/pair`。扩展的 `bridgePort` 存在各自 Chrome profile 里，多账号互不覆盖。


## 做什么 / 不做什么

- 做：连接 `ws://127.0.0.1:8790/ws`，hello 带 token + `chrome-extension://` 来源；每秒回传 `{url, page, step_id, visible_text_hash}`；按 `exec` 执行 open/click/fill_form/attach_policy/read_fields/wait。
- 不做：不读任何密钥/验证码/密码输入框的值（`read_fields` 只回 presence）；不执行 shell；不代登录、不代过验证码、不代付款。

## 文件

- `background.js`：桥连接、鉴权、exec 转发、voice 播报、断线重连（5s）与 20s ping
- `content.js`：状态回传（SHA-256 截断文本哈希）、文本/可访问性树匹配、动作执行、敏感输入黑名单
- `popup.html/js`：token/端口设置与连接状态

## 安全

- 只连 127.0.0.1；token 存 `chrome.storage.local`
- 服务端（本地桥）还会校验 token 与来源，扩展被反冒充不了
- 状态回传只发白名单字段；页面侧不发 innerText 原文，只发哈希
- `frames_text` 例外：采集/诊断时会读取页面文本（含 shadow DOM，最多 40k 字符）并回传桥；只对需要的后台页调用，不要用于支付/密码等敏感页面
- 文件上传动作只允许 `http(s)` 的 `file_url`，单文件上限 10MB
