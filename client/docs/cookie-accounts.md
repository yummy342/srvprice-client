# Cookie 包（按平台主账号）与 console 上报

Cookie 数据只落在本机 `%LOCALAPPDATA%\srvprice-client\cookies\`，不进仓库/npm 包。

## 包主键 = 平台主账号

- 目录：`cookies/accounts/<平台主账号>/state.json`，例如 `aliyun_1199295702385549`。
- 主账号从当前浏览器 cookie 派生：阿里云 `login_current_pk` → CSDN `UserName` → 火山 → 智谱 → 其他安全 id。
- **不再使用 acc1/acc2**（那只是发布 worker 的节点标签）。
- 包内 `platforms` 记录每个域名的平台账号身份（`by/id/id_hash/display`）；同域换账号会出现在 `changed_platform_accounts`。
- `node_id` 仅作为机器元数据保留，不参与包主键。

## 命令

```bash
srvprice-client cookies save                    # 抓本机 cookie → 按检测到的主账号落包；并自动上报元数据
srvprice-client cookies save --no-report        # 只落包，不上报
srvprice-client cookies list                    # 列出账号包（只回元数据）
srvprice-client cookies account                 # 查看默认账号/解析结果
srvprice-client cookies account set <平台主账号>  # 检测不到主账号时兜底
srvprice-client cookies restore [--account X] [--file f] [--force]
srvprice-client cookies report [--no-machine-info] [--no-ip]
srvprice-client cookie keepalive [--all] [--dry-run]
```

- `restore --file` 文件不存在会直接报错，不会回退成别的包；包内 `account_id` 与请求账号不一致需 `--force`。
- 只有旧版 `cookies/state.json` 的用户可直接 `cookies restore`（legacy 回退）。

## 上报内容（无 cookie 值）

`cookies save`/`cookies report` 在已登录 srvprice（`srvprice-client login`）时上报：

- 每个平台的 cookie 数量、平台账号 `{by,id,id_hash,display}`；
- 机器：主机名 + 硬件哈希（MachineGuid+CPU 的 SHA-256 前 16 位，原始值不落盘）；
- IP：服务端看到的请求 IP；客户端可选公网 IP 仅作提示。

cookie 名/值**永不**进入 payload、数据库或 console。

## 环境变量

| 变量 | 作用 |
|---|---|
| `SRVPRICE_COOKIE_ACCOUNT` | 覆盖默认账号（优先于 config，低于 `--account`） |
| `SRVPRICE_COOKIE_DIR` | 覆盖 cookie 存储目录（测试/多实例） |
| `SRVPRICE_NO_IP=1` | 不调用 ipify 获取客户端公网 IP |
| `SRVPRICE_NO_REPORT=1` | `cookies save` 不自动上报（显式 `cookies report` 不受影响） |

## 模式

- 检测到平台主账号时以检测结果为准，`config.cookies.account_id` 仅在检测不出时兜底；
- 配置与检测不一致会在 `cookies save` 输出里给出 `account_config_mismatch`，并把包写到真实主账号目录，避免串包。
