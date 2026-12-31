# 模型支持包（model-support/v1）

publish / video 两条线「该用哪个模型、按什么顺序兜底、当前是否可用」的唯一清单。
随包数据在 `data/model-support.json`，客户端只读它，不调用模型、不碰 key。

**职责边界**：`srvprice` = cookie（账号 cookie 快照/保活/转移/上报）；`tokenexchage` = 模型路由
（本包的远端 canonical 与路由面归 tokenexchage.com；`alli.website/v1` 是国际面，同一套别名）。

**2026-12-30 更新（version 2026-12-30.1）**：
- `fm-v1-lite` 池接入七牛 **qiniu/conatus-free**（限时免费 2026-10-24~2026-12-31，实名用户每日 1 亿 Token；实测 200 但有限流 429 → 聚合器按模型级冷却 5 分钟，key 不记错）。
- 两面名：sg 面 `fm/conatus-free`（alli.website）；43 面 `qiniu/conatus-free`（tokenexchage /tp/tiers）。适配器 `platforms/qiniu.js`（上游 api.qnaigc.com/v1，Bearer；对外短名 conatus-free，请求前 prepareBody 改回上游名 `qiniu/conatus-free`）。
- 2026-12-30 实测 `/v1/tiers` 拼池数（随平台日配额浮动）：lite own sg 14 / 43 13；standard sg 69 / 43 60；pro sg 3 / 43 9。
- 活动 12-31 到期后该模型预期 403/失效（聚合器自动冷却）；需要时摘除 platforms.json 的 qiniu 条目（或 poolEnabled=false 热生效）。

**2026-12-20 实测要点**：
- 两面 key 不互通：alli key 打 tokenexchage 401、tokenexchage key 打 alli 401 → 各用对应控制台 key。
- chat 三档（alli 面）实测 200：`fm-v1-lite`→glm-z1-flashx（约 3.7s）、`fm-v1-standard`→glm-5（约 11.4s）、`fm-v1-pro`→DeepSeek-V4.1-Flash（约 34.7s）。
- `auto/tts` 200（tokenexchage 面，选到 mimo-v2.5-tts，返回 `{"object":"audio.speech","format":"wav","audio_base64":...}`）。
- `auto/video` 200（选到 52pojie/cogvideox-flash，约 55s 返回 task id）；轮询 **`GET /v1/videos/generations/{id}`**（完整 id）→ `status=succeeded` + mp4 URL；`GET /v1/videos/{id}` 会 404。
- 付费项实测（2026-12-20）：
  - `agnes-video/agnes-video-2.5-flash`（付费，zhao 充值 key）：alli 面 `POST /v1/videos` 200 → id `agnes-video:zhao:task_…` → 约 130s 出 mp4；tokenexchage 面该名 400（只认 `agnes-video-2.5-flash` / `agnes-video-2.5` / `agnes-video-v2.0`），bare 名 500 fetch failed → 43 面当前不通，走 alli 面。
  - `publish.image` MXAPI `nano-pro`：POST `https://open.mxapi.org/api/v2/nano-pro` → task_id → 约 20s completed → jpeg 1376×768 473KB（约 ¥0.15/张）。
  - `paid_options`（百炼 TTS、混元/Wan 等）仍未实测，`verified:false`。
- **视频模型包（可购买点数包 · 全模态）**（version `2026-12-20.5`，`profiles.video.packs`）：
  - tokenexchage 市场按积分买组合包，**买完直接用已有 tokenexchage API key 调 `auto/*` 别名**（video/tts/image/asr/lipsync），不用逐家厂商输入 key。
  - 三档：入门 ¥39 / 3,900 积分（60 秒视频 + 5000 字 TTS + 5 张图 + 30 分钟 ASR + 10 秒口型，90 天）；标准 ¥129 / 12,900（200 秒 + 2 万字 + 20 张 + 2 小时 + 40 秒，180 天）；专业 ¥299 / 29,900（600 秒 + 6 万字 + 60 张 + 6 小时 + 120 秒，365 天）。
  - 各模态独立计数、成功才扣、用尽硬停（402 `pack_quota_exhausted`）、包尽回落账号原有路径（自有 key → 市场订阅 → 免费池）。
  - **`status: live`（2026-12-20 已上架）**：tokenexchage 控制台 · 交易市场 · 模型包（api：`GET https://tokenexchage.com/api/gateway/pack/list` · `POST /pack/buy {api_key, pack_id}` · `GET /pack/my?api_key=`；聚合器按模态 `pack/check` → 成功后 `pack/consume` 扣量，`user_pack` / `user_pack_usage` 表，ref 幂等）。43 E2E 13/13 通过。
  - 供给：包内调用走聚合器现有 `auto/*` 池（视频 52pojie→agnes-video、TTS 52pojie mimo/云知声/CF、图 qwen 到期无源…）；Phase 2 接 百炼/腾讯云/fal 等付费 key（当前 TTS/ASR/口型额度已计入包但 ASR/口型无上游供给）。
  - 方案稿：`C:\Users\zhaowei\Downloads\video-模型包-点数包-方案-20261220.md`。

## 数据形状

```jsonc
{
  "schema_version": "model-support/v1",
  "version": "2026-12-19.1",           // 版本号可比较（按数字分段），远端更新只接受更新的版本
  "verified_at": "2026-12-19",         // 可用性核对日
  "gateway": {
    "base_url": "https://tokenexchage.com/v1",        // 模型路由（国内面，43）
    "base_url_intl": "https://alli.website/v1",       // 国际面（sg），同一套 fm-v1-* / auto/* 别名
    "naming": { "tokenexchage": "<platform>/<model>", "alli": "fm/<model>" },
    "tiers": {...}, "modality_aliases": {...}, "endpoints": {...}
  },
  "profiles": {
    "publish": {
      "roles": {
        "write": { "default": "fm-v1-pro", "fallbacks": ["fm-v1-standard", "fm-v1-lite"], "billing": "free", "paid_options": [...], ... },
        "image": { "default": "mxapi/nano-pro", "billing": "paid", "provider": "mxapi", "base_url": "https://open.mxapi.org", ... }
      }
    },
    "video": {
      "packs": {                        // 可购买点数包（全模态组合包；可选）
        "title": "视频模型包（可购买点数包 · 全模态）",
        "call_base_url": "https://tokenexchage.com/v1",
        "purchase": { "where": "...", "url": "https://tokenexchage.com/", "live": false },
        "aliases": { "video": "auto/video", "tts": "auto/tts", "image": "auto/image", "asr": "auto/asr", "lipsync": "auto/lipsync" },
        "units": { "video_seconds": {...}, "tts_chars": {...}, "image_count": {...}, "asr_minutes": {...}, "lipsync_seconds": {...} },
        "items": [
          { "id": "video-pack-starter", "name": "视频模型包·入门", "billing": "paid", "price_cny": 39, "price_points": 3900, "validity_days": 90,
            "quota": { "video_seconds": 60, "tts_chars": 5000, "image_count": 5, "asr_minutes": 30, "lipsync_seconds": 10 }, "status": "planned" }
        ],
        "rules": ["..."]
      },
      "roles": {
        "script": { "default": "fm-v1-lite", "fallbacks": ["fm-v1-standard"], "billing": "free", "paid_options": [...], ... },
        "tts":    { "default": "auto/tts", "billing": "mixed", "candidates": [{ "id": "...", "billing": "free|paid", "status": "available|unavailable", "notes": "..." }], "paid_options": [...] },
        "video":  { "default": "auto/video", "billing": "mixed", "candidates": [...], "paid_options": [...] },
        "image":  { "default": null, "status": "unavailable_on_gateway", "alternatives": [...] },
        "asr":    { "default": null, "status": "unavailable_on_gateway", ... }
      }
    }
  }
}
```

- `default` 是实际调用名（网关别名 `fm-v1-*` / `auto/*` 或具体模型名）；`null` 表示当前不可用，配合 `status` + `alternatives` 说明。
- `candidates[].status` 取 `available` / `available_with_condition` / `unavailable`（新状态以 `available` 开头即视为可用）。
- **免费 / 付费**：`roles[].billing` 取 `free` / `paid` / `mixed`；候选也带 `billing`；`paid_options` 列出该角色的付费/备选通道（`billing: paid`，或 `free` 的外部免费包），`verified:false` 表示来自方案稿未实测。口径见顶层 `billing_legend`。
- **`packs`**（可购买点数包）：`items[].billing` 取 `free`/`paid`/`mixed`；`quota` 键对应 `units`（`video_seconds`/`tts_chars`/`image_count`/`asr_minutes`/`lipsync_seconds`）；`status` 取 `planned`（未上线）/ `live`（在售）。`purchase.url`/`call_base_url` 受同一 https 主机白名单约束。
- 可用性以 `verified_at` 当天实测与网关目录（`/v1/tiers`、`/v1/models`、`/health`）为准，不保证实时。

## 命令

```bash
srvprice-client model support                          # 两条线全部角色（人读）
srvprice-client model support --profile video --json   # 只要 video profile（机器读）
srvprice-client model support --profile publish --role write --json   # 单角色详情
srvprice-client model support --refresh                # 拉远端 canonical（SRVPRICE_MODEL_SUPPORT_URL / TOKENEXCHAGE_MODEL_SUPPORT_URL，默认 https://tokenexchage.com/api/gateway/model-support）
```

- `--refresh` 只在显式调用时联网：远端通过 schema 校验且 `version` 比本地新才写入 `%LOCALAPPDATA%\srvprice-client\model-support.cache.json`；失败不改缓存。
- 远端 canonical 由 **tokenexchage（模型路由）** 提供；`srvprice.com` 不承载模型支持包（srvprice 管 cookie）。当前该端点尚未部署（404 时自动用随包数据）。
- 后续不带 `--refresh` 的调用若缓存版本更新则用缓存（source=cache），否则用随包数据（source=bundled）。

## 代码接线

| 位置 | 用法 |
|---|---|
| `lib/model_support.js` | `load()` / `refresh()` / `resolveRole(profile, role)` / `roleDefault()` / `roleField()` / `usableCandidates()` / `packs(profile)` / `text([profile])` |
| `lib/marketing_config.js` | 写作/配图默认值改为读 `publish.write` / `publish.image`（文件缺失回退原常量） |
| `lib/marketing_llm.js` | `DEFAULT_BASE` / `DEFAULT_MODEL` 读 `publish.write` |
| MCP `srvprice_model_support` | 工具参数 `{profile?, role?}`；initialize 提示里也指向它 |
| `bin/srvprice-client.js` | `model support ...` 子命令 |

## 更新流程（待办）

1. 改 `data/model-support.json`（版本号必须递增，如 `2026-12-20.1`）。
2. `npm test`（`test/model-support.test.js` 校验 schema 与关键默认值）。
3. 发版；或把同一份 JSON 放到 `https://tokenexchage.com/api/gateway/model-support`（tokenexchage / 43）供客户端 `--refresh` 拉取（尚未部署）。
