# 云端账本的组装与恢复

2026 年 12 月 12 日起，Cloudflare 独占正式账户写入，Mac 保持停写且自动启动关闭。12 月 14 日首日复查及生产备份恢复均通过，详见[迁移记录](../CURRENT_TASK.md)。回退前先按[切换与回退手册](正式切换与回退手册.md)停写云端并核账。下列命令供隔离验证和经授权的维护使用，组装产物与备份保存在私有目录。


## TypeScript 账本

正式账本实现在 `ledger-ts/`。原生网页入口、私有行情服务和 SQLite Durable Object 分开部署。每个环境有独立的账本脚本、命名空间和凭据。完整 Python 账本保留作同输入对账与回退验证。

在 `cloudflare/ledger-ts` 中运行以下命令。最后一条把本次源码和环境配置组装到一个新目录，便于确认实际部署的是哪个版本。

```sh
npm ci
npm run check
npm test
npm run test:durable
node prepare.mjs staging ../../.omo/ts-staging
```

组装正式副本演练时将 `staging` 换成 `rehearsal` 并指定新目录。演练会分配一次性脚本名称，关闭每日备份并移除 R2 绑定。组装生产版本使用 `production` 和新目录，配置指向生产行情服务与生产备份桶。保留已有的登录、维护和备份凭据。导入凭据仅在获准恢复时临时配置。新账本初始为维护状态。

网页入口每分钟调用 `poll_plans`，每五分钟同时调用 `ensure_alarm`。账本闹钟处理撮合、记录资产快照，再检查北京时间当天的备份。共用测试桶的多个合成账户可分别将 `BACKUP_PREFIX` 配置为 `ledger/` 下各自的子目录，生产默认按 `ledger/YYYY-MM-DD.jsonl` 写入。维护、导出、导入、回退使用下文的同一套接口。

运维检查可匿名请求同一 HTTPS 入口的 `GET /api/heartbeat`。请检查响应中的 `status` 和 `backup_status`，维护、心跳过期或备份逾期时仍可能收到 HTTP 200。接口只返回这两个状态、距上次成功的秒数和近七天中断次数，禁止缓存。入口与账本启用错误日志，关闭调用日志，不启用追踪。应用仅输出事件名和异常类型。每日备份失败后下一分钟重试，登录后的资产页只在逾期时显示提示。字段、时间边界和回退步骤见[云端运维补强实施与验收](../outputs/云端运维补强实施与验收.md)。

### 工作台只读资产摘要

账本通过独立 RPC 提供 [12 字段摘要](../outputs/只读资产摘要接口.md#接口契约)。只接受本环境账本 Worker Secret `STOCKMOCK_SUMMARY_KEY` 对应的 Bearer 凭证，至少 32 个字符，禁止复用登录、维护、备份和导入凭据。生成时使用 32 字节安全随机数的十六进制表示，通过管道注入，禁止写入文件或打印。联调时由编排者将同一新值分别管道写入两端对应环境，不能从账本回读明文。维护或停写期间返回 503。

摘要复用交易行情和汇率缓存，按每批至多 4 只获取报价。账本内最多缓存 60 秒，活动轮次数据、公司行动、北京时间日期或当日基准快照改变后重新计算。摘要读取不写快照，不填充交易预览缓存。错误凭证仅在运行态限频表中按独立来源计数，合法请求在内存按 IP 限频。12 张业务表及 v1 导出格式不变。

2026-12-21 已完成[首次正式发布](../outputs/只读资产摘要接口.md#正式上线与回退)。生产账本保留登录、备份、维护三项凭据并新增摘要凭据，入口不保存摘要凭据。首发和轮换使用同一份仓库脚本与配置。后续生产操作须另行授权。

1. 在 `cloudflare/ledger-ts` 运行 `node prepare.mjs production "$RELEASE_DIR/ledger"`。脚本从仓库 `wrangler.jsonc` 生成新目录内的账本包及配置，目标必须为 `stockmock-ledger-ts-production`，保留 `LEDGER` 的 `Ledger` 类和原命名空间、`stockmock-marketdata`、`stockmock-backups-production` 及每日备份。禁止使用 `.omo` 下的隔离配置。
2. 在同一目录由编排脚本将只含新 `STOCKMOCK_SUMMARY_KEY` 的 JSON 写入 `npx wrangler deploy --config "$RELEASE_DIR/ledger/wrangler.jsonc" --secrets-file /dev/stdin` 的标准输入。禁止在命令参数、文件或日志中写入密钥。回读目标账本部署版本和绑定名称。
3. 先确认活跃账本已使用新版本。轮换时经现有入口实测新凭据 200、严格 12 键、旧凭据 401。首发时用已获准的私有候选入口连接目标账本验证，未曾配置旧凭据时改测匿名及错误凭据 401。不能从旧入口的 404 推断新版本是否生效。若尚无可用的私有验证路径，先交由编排者安排，不得提前切换。按 [Cloudflare 默认策略](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/)，活跃对象可能延后约 5 分钟加载新版本。删除或轮换凭据后要实测撤销结果。
4. 验证通过后方可切入口或工作台凭据。正式入口从仓库 `cloudflare/entry/wrangler.jsonc` 派生，使用 `stockmock`、`workers_dev: true`、`PUBLIC_ORIGIN=https://stockmock.personal-knowledge.workers.dev`，将 `LEDGER` 指向 `stockmock-ledger-ts-production` 的 `Ledger` 类，保留前端构建产物和每分钟 Cron。禁止直接使用带 `.invalid` 的模板。仅轮换时跳过入口部署，切换工作台的 `STOCKMOCK_READ_TOKEN`。
5. 每次后续部署都要核对运行版本、入口与账本绑定、账本 Secret 名称及行情和备份资源，并复验新凭据 200、匿名 401 和响应键集合。只记录状态和键名。

## Python 对照站及共用配置

1. 用 `backend/.venv/bin/python cloudflare/prepare_ledger.py .omo/staging-ledger --site staging` 将当前分支的业务模块和私有账本组装到新目录。测试站、生产站分别组装。两者使用不同的 Worker、SQLite 命名空间、R2 桶和密钥。
2. 在 `cloudflare/marketdata` 运行 `npm ci`，使用该目录的 Wrangler 配置组装私有行情服务。在 `frontend` 运行 `bun install --frozen-lockfile` 和 `bun run build`。入口配置与静态资源的对应关系见[网页入口说明](entry/README.md)。
3. 云端每日备份使用私有 R2 Standard 桶。测试站桶名为 `stockmock-backups-staging`，生产为 `stockmock-backups-production`。为 `ledger/` 设置 30 天到期的生命周期规则并回读确认。桶只供账本绑定访问。
4. 给私有账本分别配置应用密码 `PAPER_PASSWORD`、维护控制密钥 `STOCKMOCK_MAINTENANCE_KEY`、只读导出密钥 `STOCKMOCK_BACKUP_KEY`。只有导入期间需要独立的 `STOCKMOCK_IMPORT_KEY`。成功导入即使该值失效，完成演练后从 Worker 配置删除该密钥。配置文件中不得保存这些值。
5. 入口使用本环境的精确 HTTPS 地址，并将 `LEDGER` 绑定到本环境的私有脚本。首次创建的账本处于维护状态。启用前核对站点来源、绑定、账户归属和备份桶，使用合成账户完成集成验证。

## 导出与恢复

所有维护请求均经 HTTPS 入口进入同一本人账本，使用相应的 Bearer 密钥。表内容、完整回执、余额和凭据只保存在私有目录。

| 请求 | 所需凭据 | 用途 |
| --- | --- | --- |
| `GET /_maintenance/status` | 维护 | 查看维护状态和下次闹钟 |
| `POST /_maintenance/enable` | 维护 | 停写并取消闹钟 |
| `GET /_maintenance/export` | 导出 | 从同一快照读取 12 张业务表，保留原行序和索引定义 |
| `POST /_maintenance/import` | 本次导入 | 维护期间以原始 UTF-8 JSONL 为请求体导入，成功才消耗密钥 |
| `POST /_maintenance/disable` | 维护 | 开放账本并登记下次闹钟 |

当前流式导入上限为 4 MiB。演练时以实际导出字节数核对；超出时服务器返回 413，须先完成更大账本的导入和整实例内存验证。结构、行数、唯一约束或恢复后核对失败时整笔事务撤销。成功后清空会话、限流与后台轮询状态，并在下一次请求重新装配交易引擎。

本机常用命令如下。恢复使用新文件名，并沿用现有成套备份工具中的完整性和业务表行数检查。

```sh
backend/.venv/bin/python scripts/cloud_backup.py export "$SOURCE_DB" "$SOURCE_JSONL"
backend/.venv/bin/python scripts/cloud_backup.py download "$SITE_URL" "$CLOUD_JSONL"
backend/.venv/bin/python scripts/cloud_backup.py compare "$SOURCE_JSONL" "$CLOUD_JSONL"
backend/.venv/bin/python scripts/cloud_backup.py restore "$CLOUD_JSONL" "$NEW_SQLITE"
backend/.venv/bin/python scripts/cloud_backup.py collect "$SITE_URL" "$PRIVATE_BACKUP_DIR"
```

`download` 和 `collect` 从进程环境读取导出密钥。`collect` 只在专用私有目录管理其命名的副本，成功下载、重建和校验后保留最新 10 份。正式切换时另用项目原有 `scripts/backup.py create` 保存正式数据库、配置、密码、源码与静态资源的成套包。

每周账号外备份由 `scripts/cloud_backup_weekly.py` 完成：`install` 安装每周日 10:17 的 launchd 任务，`run` 下载并核对副本，存放在 `~/Library/Application Support/StockMock/cloud-weekly/`，详见 `outputs/云端运维补强实施与验收.md`。

**时间点恢复。** 先在 Worker 部署配置设置 `HOLD_WRITES=1`，验证业务请求返回 503，再执行平台恢复。此开关位于被回拨的数据库之外，闹钟和 Cron 也会检查。在恢复目标实例上调用 `/_maintenance/enable`，撤销历史会话并使当时配置的导入密钥失效。撤下该密钥，确认数据库仍处于维护状态，再解除外部停写。在维护状态登录，通过 `GET /api/rounds` 取得当前轮次，再以 `GET /api/rounds/{round_id}` 核对余额、最近委托并逐表比对。全部核对通过后才开放写入。

**正式副本演练。** `--site rehearsal` 生成随机命名的私有账本，关闭持久日志、移除 R2 绑定并关闭每日导出。将已验收的测试入口临时绑定此命名空间，在导入前用合成数据核对归属。演练结束后先停写再清除本次创建的 Worker 和命名空间，回读账号资源清单，检查测试桶与临时文件。生产切换须在休市且无活动委托时进行，全程保持一个写入方。上云或回退时均在开放目标前核对 12 张表、5 个索引、最后委托和各币种余额。
