# JSON 契约

## status --json

```json
{
  "ok": true,
  "phase": "running | starting | not_running | stopped",
  "home": "C:\\Users\\...\\srvprice-client",
  "services": {
    "bridge": { "port": 8791, "reachable": true, "connected": true, "supervisor": true, "pid": 1234 },
    "mcp": { "url": "http://127.0.0.1:3721", "up": true, "connected": true },
    "chrome": { "running": true, "extension_loaded": true, "debug_port": 9222 },
    "publisher": { "base_url": "https://pub.xgeo.asia", "authenticated": true, "user_name": "..." },
    "worker": { "running": true, "node_id": "node-xxx", "account_ids": ["default"] }
  },
  "platforms": { "zhihu": { "authenticated": true }, "juejin": { "authenticated": false } },
  "jobs": {
    "counts": { "queued": 0, "drafted": 2, "published": 10, "needs_human": 1 },
    "recent": [{ "id": "...", "platform": "zhihu", "status": "published", "attempts": 1, "note": "..." }]
  },
  "human_actions": [],
  "next": ["srvprice-client publish --file <article.md>"]
}
```

## human_actions[]

```json
{
  "id": "ha_login_zhihu",
  "kind": "login | captcha | authorization | manual_publish | confirm_cover",
  "platform": "zhihu",
  "account_id": "default",
  "job_id": "...",
  "message": "请在 Chrome 里登录 知乎",
  "url": "https://www.zhihu.com/signin",
  "created_at": "2026-12-08T...",
  "resume": { "command": "srvprice-client up", "auto": true }
}
```

## publish --json

```json
{
  "ok": true,
  "article_id": "...",
  "duplicate": false,
  "jobs": [
    { "id": "...", "platform": "jianshu", "status": "published",
      "url": "https://www.jianshu.com/p/....", "note": "发布成功 ..." }
  ],
  "skipped": ["smzdm"],
  "skip_reasons": [{ "platform": "smzdm", "code": "tier3", "message": "..." }],
  "warnings": ["标题超过 30 字，已截断"],
  "human_actions": []
}
```

## flow 文件

```json
{
  "id": "juejin.publish",
  "version": 1,
  "status": "draft | active | deprecated",
  "vendor": "juejin",
  "title": "...",
  "entry": "https://juejin.cn/editor/drafts",
  "variables": { "url": "MCP 草稿链接" },
  "steps": [
    {
      "step_id": "open_draft",
      "do": { "action": "open", "url": "{{url}}", "new_tab": true },
      "verify": { "text": "发布|草稿", "timeout_ms": 20000 },
      "fail_when": { "text": "扫码登录|请先登录" },
      "login_wall": { "message": "...", "timeout_ms": 600000, "auto": { "text": "" } },
      "optional": false,
      "human": false,
      "sensitive": false
    }
  ]
}
```

动作（节选）：`open` `click`（`match.text` 支持 `a|b` 候选、`last`）`click_selector`
`dom_click` `dom_click_contains` `dom_type`（`match.placeholder` 支持 `a|b`）`real_click`
`real_type` `press_key` `fill_by_placeholder`（需 debugger）`wait` `set_file_input`。

## 退出码

- `0` 成功
- `2` 用法/参数
- `5` 依赖/健康
- `6` 运行时失败
- `7` 需要人工动作
