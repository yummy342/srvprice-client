# 产品视频自动发布（国内平台）

走 srvprice-client 自带浏览器扩展的 `/exec` 通道（专用 Chrome 已登录各平台），不用 Playwright 独立 profile。

## 平台

| 平台 | flow | 标题上限 |
|---|---|---|
| 抖音 | `douyin.video.publish` | 30 |
| 小红书 | `xiaohongshu.video.publish` | 20 |
| 视频号 | `weixin-channels.video.publish` | 22 |
| 快手 | `kuaishou.video.publish` | 500 |
| B站 | `bilibili.video.publish` | 80 |

流程文件：`flows/<platform>.video.publish.json`（`status: draft`，首次实发前先验证选择器）。

平台实测状态（2026-12-18）：
- B站：已实测上传、标题、分区（默认知识）、标签、简介到草稿表单；公开发布步骤待用户确认后实发验证。
- 视频号：Wujie shadow DOM 页面；已实测上传、描述（`div.input-editor`）、短标题；发表按钮已启用，公开发布待确认。
- 快手：已实测上传、描述编辑器（`#work-description-edit`）、新手引导/手机号码验证识别；当前账号上传会弹手机短信验证（`needs_sms`）。
- 抖音：已扫码登录；已实测上传、标题、作品描述/话题填充到 `post/video` 表单；公开发布待确认。
- 小红书：如账号被平台冻结/限制，互动自动化暂停；发布流程 `fill_body` 已改用 `fill_editor`。

## 扩展能力（0.2.16+ 本次新增）

- `upload_local`：通过 `chrome.debugger` 的 `DOM.setFileInputFiles` 给 `input[type=file]` 塞本地视频文件。
  支持穿透 open shadow DOM（视频号 `wujie-app`），自动把 Windows 正斜杠路径转反斜杠；新标签会主动聚焦 Chrome 窗口（避免后台标签 media 挂起）。
  `debugger` 权限已在 `extension/manifest.json` 设为必选权限，扩展加载即生效（无需再点「启用高级操作」）。
- `wait_selector` / `wait_selector_gone` / `wait_text` / `wait_text_gone`：等表格/编辑器/上传完成/成功提示/文字消失；均穿透 shadow DOM。
- `fill_title` / `fill_body` / `fill_editor` / `fill_tags`：填充标题、contenteditable 正文与标签。
  `fill_editor` 走 CDP `Input.insertText`（Quill/视频号 shadow DOM 编辑器可用），`fill_tags` 逐个回车创建标签（B站）。

## 队列命令

```bash
# 1) 批量导入（spec 支持单个 job / {jobs:[]} / 数组；accounts x platforms 展开、stagger_minutes 错峰）
srvprice-client video add --spec jobs.json
# 直接接 video 角色包目录（读 storyboard.json + out/video.mp4 + cover.png）
srvprice-client video add --dir C:/project/video-agent/pilot/remotion-video \
  --platforms douyin,xiaohongshu --accounts default --publish-at "2026-12-18 09:00" --tags "产品,演示"

srvprice-client video add --spec jobs.json --dry-run   # 预览不落库
srvprice-client video list [--status pending,done,failed,needs_login,needs_sms,needs_human]
srvprice-client video tick                             # 预览到期任务
srvprice-client video tick --live                      # 真正发布到期任务
srvprice-client video retry <id>
srvprice-client video cancel <id>
```

spec 示例：

```json
{
  "video": "C:/path/video.mp4",
  "title": "产品演示视频",
  "content": "产品功能演示，欢迎咨询。",
  "tags": ["产品", "演示"],
  "accounts": ["default"],
  "platforms": ["douyin", "xiaohongshu", "weixin-channels", "kuaishou"],
  "publish_at": "2026-12-18 09:00",
  "stagger_minutes": 5
}
```

publish_at 支持 `YYYY-MM-DD HH:MM` / ISO / `now` / `+10m` / `+1h` / `+2d`。
同视频+标题+文案+标签+账号+平台重复导入自动跳过（文件改动后算新任务）。

## 多账号（按平台存、矩阵对齐）

- 存储：`%LOCALAPPDATA%\srvprice-client\video-accounts\platforms\<platform>\<账号名>.json`（0600，不打印 cookie 值）。
- 逻辑账号名 = 跨平台同一身份标签（例如同一手机号用同一个名字 `phone1`）；同一账号名在各平台占同一列。
- 账号总数 = 账号名并集；某个平台只有 2 个账号时，第 3/4 列该平台自动跳过（不生成任务），不会补齐乱配。
- 切账号只清目标平台域再导入该平台该账号的 cookie，切小红书账号不影响抖音登录。
- 顺序：`video accounts order phone1,phone2,phone3,phone4`；不设则自然排序（数字优先）。
- 登录态判定不看 cookie 总数（游客 cookie 也会存），按各平台关键会话 cookie 判断：抖音 `sessionid`、小红书 `web_session`、视频号 `sessionid`、快手 `passToken`、B站 `SESSDATA`；未登录的平台自动记为空，不占矩阵列。
- 兼容旧版整包快照 `video-accounts/<name>.json`（按域名过滤后作为各平台账号来源）。

```bash
# 在专用 Chrome 登录某平台账号后，按平台存（同一身份跨平台用同一账号名）
srvprice-client video accounts save phone1 --platform douyin
srvprice-client video accounts save phone1 --platform xiaohongshu
srvprice-client video accounts save phone2 --platform douyin
# 不写 --platform 时把当前浏览器各平台登录态都存到该账号名
srvprice-client video accounts save main
srvprice-client video accounts matrix          # 看矩阵：总数、每列账号、每平台 cookie 数
srvprice-client video accounts list
srvprice-client video accounts order phone1,phone2,phone3,phone4
# 切换：不带参数弹出单选窗口；也可以直接写账号名或序号 1
srvprice-client video accounts use
srvprice-client video accounts use 1
```

发布时选择账号（每次发布弹出多选框，勾选 账号×平台 行，默认全选）：

```bash
srvprice-client video add --dir <taskdir> --platforms douyin,xiaohongshu --pick
```

- `--pick` 弹 Windows WinForms 多选框；勾选结果写入 `targets` 按顺序排期。
- `--accounts phone1,phone2` 也可自动按矩阵对齐；`--slots 1,2` 用序号选列。
- spec 里显式写 `"aligned": false` 可关闭矩阵过滤（恢复旧的全笛卡尔积）。
- Agent 里：先 `video accounts matrix` 展示列给用户，或直接跑 `video add ... --pick` 让用户勾选；agent 只处理账号名，不接触 cookie。
- 旧的 `cookies/accounts/<id>/state.json` 仍兼容作为回退。

## 互赞/互评/回复/发现

队列命令（执行前按 `account` 自动切换 cookie 快照）：

```bash
# 同一条链接，用多个账号各点赞+评论；账号间错峰 60 秒；评论按账号轮换
srvprice-client video engage add --platform xiaohongshu --url "https://www.xiaohongshu.com/explore/<id>?xsec_token=..." \
  --accounts phone1,phone2 --like --comments "内容很实用||讲得清楚，收藏了" --stagger-seconds 60
# 回复评论：最新一条 / 关键词匹配 / 指定评论 id（与 --comments 组合）
srvprice-client video engage add --platform douyin --url "https://www.douyin.com/video/<id>" \
  --accounts phone1 --comments "回复文案||备用文案" --reply-latest
srvprice-client video engage add --platform douyin --url "https://www.douyin.com/video/<id>" \
  --accounts phone1 --comment "回复文案" --reply-keyword "多少钱"
srvprice-client video engage add --platform douyin --url "https://www.douyin.com/video/<id>" \
  --accounts phone1 --comment "回复文案" --reply-comment-id "<评论id>"
# 外部引流：默认 approval=draft（不执行），--approval approved 才放行
srvprice-client video engage add --spec engage.json [--approval draft|approved] [--dry-run]
srvprice-client video engage add --from-candidates engage-candidates.json --candidate-ids a,b [--accounts ...] [--comments "a||b"] [--dry-run]

srvprice-client video engage list [--status pending,done,failed,needs_login,needs_sms]
srvprice-client video engage tick            # 预览到期任务
srvprice-client video engage tick --live --limit 1   # 单次只执行 1 条，建议配合调度错峰
srvprice-client video engage retry <id>
srvprice-client video engage cancel <id>

# 只读抓评论 / 找同类视频（不互动、不入队）
srvprice-client video engage comments --platform douyin --url "https://www.douyin.com/video/<id>" [--limit 50] [--out comments.json]
srvprice-client video engage discover --platform douyin --query "AI 工具" [--limit 20] [--out discover.json] [--dry-run]

# 候选审批：approve 才转成 comment/reply 任务入队；reject 只改状态
srvprice-client video engage candidates list [--status pending|approved|rejected]
srvprice-client video engage candidates approve <ids> [--accounts phone1,phone2] [--comments "a||b"] [--dry-run]
srvprice-client video engage candidates reject <ids>

# 查看限速策略与今日用量
srvprice-client video engage policy
```

- 支持平台：小红书 / 抖音 / B站 / 快手；流程文件 `flows/<platform>.engage.{like,comment,reply,comments,discover}.json`。
- 视频号：`weixin-channels` 在 `lib/videoengage.js` 标为 `manual`（网页端评论入口待实测），`engage add/tick` 明确拒绝自动互动；只做人工处理，不硬造选择器。
- 幂等：同平台+链接+账号+动作+文案+回复目标的 key 已存在即跳过（不会重复点导致取消赞）；失败需显式 `retry`。
- 状态：`done` / `failed` / `needs_login` / `needs_sms` / `needs_human` / `pending` / `running` / `cancelled`。
- 队列文件 `%LOCALAPPDATA%\srvprice-client\engage-queue.json`，日志 `engage-logs/`。
- 候选表 `%LOCALAPPDATA%\srvprice-client\engage-candidates.json` 与队列分离；discover 只写候选，approve 前队列不新增任务。
- 限速与审批（`lib/engagepolicy.js`）：读取 `engage-policy.json`，缺省每账号每日 comment 10 / reply 15 / like 30、最小动作间隔 90s、同视频同账号最多 1 条评论、外部引流默认需审批、文案禁带链接/手机号/微信号/二维码；超限或未审批时任务保持 pending 并记入 `engage-logs/policy-decisions.jsonl`。
- 冷却：`needs_login` / `needs_sms` 会写入 `engage-policy-state.json`，只停该账号的互动任务（默认 3600s），不影响其他账号和发布队列。
- 选择器是按各平台 web 版写的 draft，首次对某平台使用前先用 `engage tick --live --limit 1` 实测并校准；
  小红书笔记链接需要带 `xsec_token`。
- 平台风控很严（频繁互动/导流/异常评论会触发限制、封禁），不要高频率批量刷；如账号被平台冻结/限制，该账号互动自动化停用。
- 未注册自动定时任务，避免误跑；需要时手动 `tick --live` 或自行加计划任务。

### 实测校准（2026-12-20）

- B站：`engage discover --query` 已验证（卡片走自定义元素 + shadow DOM，按 `bilibili.com/video/BV` 过滤广告/直播）；`engage comments` 已在公开视频实测抓到作者/正文/时间/点赞（`bili-comment-thread-renderer` 在 shadow DOM 内）。B站评论 id 未暴露在 DOM 中，按 id 回复不可用，用 latest/keyword。
- 小红书：`engage discover --query` 已验证（搜索结果是 `/search_result/<id>?xsec_token=...` 链接，已纳入 url_pattern）；`engage comments` 已在公开笔记实测抓到作者/正文/时间/评论 id。
- 抖音：`engage discover --query` 已验证（按 `douyin.com/video/` 过滤）；`engage comments` 已在公开视频实测抓到作者/正文/评论 id（取自 `tooltip_<id>`）。正文/时间/点赞在同一文本块内，未拆字段；回复/评论提交选择器仍待实测。
- 快手：公开搜索页当前浏览器登录态不足（提示「登录即可享受」「立即登录」），`engage discover` / `engage comments` 实测未通过，需要登录态后再校准。
- 视频号：标记 manual，未做自动互动。
- reply/comment 的提交动作（点回复/填框/发送）尚未在自家视频上实测发帖，选择器保持 draft，首次使用按 `engage tick --live --limit 1` 校准。

## 定时

已注册 Windows 计划任务 `srvprice-video-publish-tick`：每分钟执行
`node <srvprice-client 安装路径>\bin\srvprice-client.js video tick --live`
（`video-tick.lock` 防重入；没有到期任务直接退出）。

## 状态与日志

- `done` / `failed` / `needs_login` / `needs_sms` / `needs_human` / `pending` / `running` / `cancelled`。
- 队列文件：`%LOCALAPPDATA%\srvprice-client\video-queue.json`
- 每步结果日志：`%LOCALAPPDATA%\srvprice-client\video-logs\<id>-<attempt>.json`
- 失败可 `video retry <id>`；登录/验证码/短信验证在专用 Chrome 人工处理后，`retry` 或 `tick --live`。

## 首次启用检查

1. `srvprice-client up` 确认专用 Chrome/扩展已连（`/health` connected true）。
2. `extension/manifest.json` 已把 `debugger` 设为必选权限；确认扩展为最新版并已重载。
3. 先手动 `video tick --live` 跑一条测试视频，观察 `video-logs/` 中每一步结果。
4. 选择器可能随平台改版：改对应 `flows/<platform>.video.publish.json` 的 selector。
