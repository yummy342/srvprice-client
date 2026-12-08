# 平台矩阵（2026-12-08）

规则来源 `data/publish-matrix.json`。MCP 同步负责建草稿；`status:"active"` 的 flow 才负责点发布。

| 平台 | id | 标题上限 | 正文格式 | 必填 | 默认策略 | 登录 |
|---|---|---|---|---|---|---|
| 知乎 | zhihu | 100 | markdown | 标签 | 草稿（flow draft） | https://www.zhihu.com/signin |
| 头条号 | toutiao | 30 | plain | — | 草稿/人工（MANUAL_ONLY） | https://mp.toutiao.com/ |
| 百家号 | baijiahao | 30 | plain | — | 草稿/人工（MANUAL_ONLY） | https://baijiahao.baidu.com/ |
| 博客园 | cnblogs | 100 | markdown | — | 自动候选（flow draft） | https://account.cnblogs.com/signin |
| 腾讯云 | tencentcloud | 100 | markdown | 封面 | 自动候选（flow draft） | https://cloud.tencent.com/login |
| 微信公众号 | wechat_draft | 60 | markdown | AppID/Secret | 只建草稿（API，无公网 URL） | https://mp.weixin.qq.com/ |
| 微博 | weibo | 30 | plain | — | 自动候选（flow draft） | https://passport.weibo.com/sso/signin |
| 掘金 | juejin | 100 | markdown | 分类+标签 | 自动候选（flow draft） | https://juejin.cn/login |
| 小红书 | xiaohongshu | 20 | plain | 封面/图片 | 草稿/人工（媒体强依赖） | https://www.xiaohongshu.com/login |
| 抖音 | douyin | 30 | plain | 封面/媒体 | 草稿/人工 | https://creator.douyin.com/ |
| B站专栏 | bilibili | 40 | plain | 封面/分区 | 草稿/人工 | https://passport.bilibili.com/login |
| 网易号 | netease | 50 | plain | — | 自动候选（flow draft） | https://mp.163.com/ |
| 51CTO | 51cto | 60 | markdown | 二级分类 | 自动候选（flow draft，真实点击） | https://home.51cto.com/login |
| 简书 | jianshu | 100 | markdown | 文集（默认「AI 工具」） | **active** | https://www.jianshu.com/sign_in |
| SegmentFault | segmentfault | 100 | markdown | 标签 | 草稿（flow draft，真实点击） | https://segmentfault.com/user/login |
| 开源中国 | oschina | 100 | markdown | — | 草稿/人工（MANUAL_ONLY，风控） | https://www.oschina.net/home/login |
| 阿里云 | aliyun | 100 | markdown | — | 自动候选（flow draft） | https://account.aliyun.com/login/login.htm |
| CSDN | csdn | 100 | markdown | 标签 | 草稿（flow draft，真实点击） | https://passport.csdn.net/login |

## 标题/正文转换

- `formats.prepare()` 按 `title_max` 用 Unicode 码点截断并补「…」。
- `plain` 平台：去 Markdown 标题/粗体/链接/图片/围栏，列表统一 `· `。
- 纯文本平台不要再塞 `##` / `**`，会被平台判格式异常。

## 自动发布等级

- `active` flow：worker 会打开草稿 → 点发布 → 抓公网 URL 并 HTTP 校验。
- `draft` flow：只建草稿，返回 draftUrl（worker 不点发布）。
- `MANUAL_ONLY`（baijiahao/toutiao/wechat/oschina）：即使 flow active 也不自动点。

## 让平台升级为自动发布

```bash
srvprice-client flow doctor --platform <id> --live --promote
```

成功条件：flow 跑完 + 抓到 `article_url_re` 匹配的公网 URL。
失败时保留草稿，`flow_health` 连续失败 2 次会把用户副本降回 draft。
