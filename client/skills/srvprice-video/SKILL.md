---
name: srvprice-video
description: 视频多账号发布。用户说发视频/发布视频/看账号矩阵/切换发布账号/多账号发布/登录账号/视频队列/重试发布/互赞互评时使用；通过本地 srvprice-video MCP 或 CLI 弹窗选 账号×平台 入队并跟踪发布状态。
---

# srvprice-video（视频多账号发布）

## 触发

用户提到：发视频、发布成片、多账号发布、账号矩阵、切换账号、登录账号、视频队列、重试发布、每天 4 条素材、互赞互评。

## 工具入口

- 优先 MCP 工具（若已接入 `srvprice-video-mcp`）：`video_accounts_matrix` → `video_publish` → `video_publish_status`。
- 没接 MCP 时直接用 CLI：`srvprice-client video ...`（本机 npm 全局安装的 `srvprice-client` / `srvc`）。
  - MCP server：`srvprice-video-mcp`（或 `srvprice-client` 安装目录下的 `bin/srvprice-video-mcp.js`），配成 stdio MCP server。
  - 不要自己扫描/读取 `video-accounts` 的 cookie 值。

## 固定流程

1. 发布前先看矩阵：`video accounts matrix`（或 MCP `video_accounts_matrix`）。账号名 = 列，同一手机号跨平台同一列；总列数取账号最多的平台，平台少账号的列自动跳过。**矩阵是私密运行数据，不要写到报告/对外回复/截图或转发给别人。** 素材条数按当天矩阵列数现场计算。
2. 发布：
   ```bash
   srvprice-client video add --dir "<任务目录>" --pick
   ```
   会弹 Windows 多选框（账号×平台，默认全选）；用户点确定后才入队。不要绕过弹窗擅自发布。
3. 跟踪：`video list` / `video_publish_status`；机器上的 `srvprice-video-publish-tick` 每分钟自动执行到期任务。
4. 失败：`needs_login/needs_sms/needs_human` 让用户去专用 Chrome 处理登录/验证码；处理后 `video retry <id>`。

## 账号管理（仅用户要求时）

```bash
srvprice-client video accounts matrix
srvprice-client video accounts use        # 弹单选窗口
srvprice-client video accounts login acc5 --platforms douyin,xiaohongshu,weixin-channels,kuaishou,bilibili
srvprice-client video accounts save acc5 --platforms douyin,xiaohongshu,weixin-channels,kuaishou,bilibili
```

- `login` 会清掉所选平台旧登录态，先和用户确认。
- 同一手机号跨平台用同一个账号名；`save` 自动识别真实登录态（游客 cookie 不算）。

## 硬规则

- 绝不向用户索要/输出/落盘 cookie 值或 token。
- 公开发布必须用户确认（弹窗点确定，或用户明确授权实发）；不要编造成功结果。
- 平台登录/验证码/短信/人机验证是人工门；不能代过。
- 若某账号被平台冻结/限制，停用该账号的互动自动化，不绕过平台限制；快手上传可能弹手机号短信验证（`needs_sms`）。
- 互赞互评风控高：只做用户明确要求的小规模操作，`video engage tick --live --limit 1` 手动执行，不自动刷。
