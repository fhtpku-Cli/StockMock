# Cloudflare 第 0 阶段免费版验证

2026-11-29，在独立分支 `codex/cloudflare-phase0` 上完成。本人授权在自己的 Cloudflare 账号部署临时资源，先用免费版。本轮沿用此前确认的 Free 套餐，未办理订阅或升级。此次凭据可部署 Worker、读取运行指标，订阅查询接口返回 403，未独立复核账单。正式服务继续在 Mac 上运行。

**第 0 阶段代表性交易和网页入口均已达标。** 账本采用独立 Python 实例，16 组成对交易的结果一致，最高观测内存为 84.84 MB。后续采用原生 JavaScript 网页入口，本次 8 组对照中该入口最高观测为 1.62 MB，FastAPI 对照入口为 103.47 MB。迁移开发进入第 1 阶段；完整应用、持久登录、真实行情和正式切换分别在后续阶段验收。

## 网页入口云端对照

北京时间 2026-11-29 07:43 至 07:45，免费账号下部署了两个受保护的临时 HTTP 入口，绑定同一私有 Python SQLite Durable Object。原生 JavaScript 入口的最高整实例观测为 1,616,262 字节，FastAPI 入口为 103,473,790 字节。轻量入口在本轮代表性路由下通过小于 100 MB 的目标。

| 北京时间 | FastAPI 字节数 | 原生 JavaScript 字节数 |
| --- | ---: | ---: |
| 07:43 | 103,470,423 | 1,615,069 |
| 07:44 | 103,473,790 | 1,616,262 |
| 07:45 | 90,977,503 | 1,352,541 |

分别按脚本名、部署版本与 fetch 事件读取 `workersInvocationsAdaptive.max.memoryUsageBytes`。三个请求分钟都有结果。客户端两组各完成 64 次 HTTP 请求，平台聚合请求数分别为 63 和 64；内存按平台已观测样本报告。部署后首次访问以及后续连续调用均包含在内，未将单个 HTTP 请求标记为确定的冷启动。

| 场景 | 执行与观察 | 本地私有证据文件 |
| --- | --- | --- |
| 同一套账本的有效与无效流程 | `exercise.py` 每版八组。读写缺凭据返回 403，数量为零返回 422；无效请求前后完整读取摘要一致。有效单买入 100 股，现金 998999.50，资金流水两笔，完整快照 999999.50。另核对了拒绝确由应用返回。 | `http-pairs.jsonl`、`auth-check.json` |
| 网页入口内存达标 | `metric_read.py` 核对回执部署版本，再由 `summarize.py` 校验所有交易分钟、逐组账务及拒绝情况。 | `summary.json`、`fast-queries.jsonl`、`native-queries.jsonl`、对应的部署日志 |
| 清理 | `cleanup.py` 仅删除本轮三个 Worker。账号 Worker 与 DO 命名空间清单逐项恢复为 4 和 0。 | `before.json`、`after.json` |

复现时从仓库根目录执行 `python3.14 probes/cloudflare-phase0/prepare_comparison.py <新私有目录> --http-entry`，依次部署 `ledger`、`fast` 与 `native`，前两者使用已有 pywrangler、后者使用 Wrangler。随后运行 `python3.14 probes/cloudflare-phase0/http_entry/exercise.py <新私有目录> <workers子域名>`。两入口的鉴权使用临时 Bearer。正式登录 Cookie、完整前后端、实际全量依赖与全天负载仍须分别在后续阶段验收。

该次入口实测的本地私有证据目录为 `.omo/evidence/http-entry/`。

## 账本拆分前后的云端对照

2026-11-29 北京时间 07:18–07:20，两个免费版 SQLite Durable Object 分别执行相同的 16 笔合成买单。合并版同时加载网页框架与账本，拆分版通过独立网页入口调用私有账本。运行时逐笔核对了模块加载状态，合并版账本载入 FastAPI，拆分版账本仅载入交易所需依赖；两边共用的 9 个依赖版本完全一致。

| 北京时间 | 合并版账本整实例（字节） | 拆分版账本整实例（字节） |
| --- | ---: | ---: |
| 07:18 | 88,080,883 | 84,843,020 |
| 07:19 | 90,178,035 | 84,715,660 |
| 07:20 | 88,170,739 | 83,884,300 |

上表采用 Cloudflare 对整实例的周期采样，按当前部署版本与命名空间关联，汇总回读中每个交易分钟的最高值。两组最高值相差 5,335,015 字节（5.92%）。首轮合并版观测过 116.00 MB，这次合并版最高为 90.18 MB。拆分带来的降幅按同轮对照计算。分钟采样无法辨别一次调用内部的瞬时峰值。[Cloudflare 内存指标说明](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/#memory-usage)

| 交易实例的执行情况 | 合并版 CPU / 经过时间（毫秒） | 拆分版 CPU / 经过时间（毫秒） |
| --- | --- | --- |
| 实例准备账户后的首次交易，每版 2 笔 | 37–232 / 88–290 | 25–175 / 47–204 |
| 同一实例的后续交易，每版 14 笔 | 27–53 / 80–109 | 20–38 / 49–65 |

计时取自全部 32 条成功的 `LedgerProbe.measure_tick` 平台跟踪。前 15 组在两边的实例内连续完成，计数均从 1 增至 15。第 16 组在准备账户时客户端连接中断，随后两边重新准备同一合成账户，分别在新实例完成首笔交易。每笔都满足 CPU 小于 5 秒、经过时间小于 30 秒。

每次从 10,548 字节状态和 200 条证券目录开始，买入 100 股。两边每笔都扣本金 1,000.00 元、费用 0.50 元，现金余额 998,999.50 元，快照总资产 999,999.50 元，快照完整且有成功心跳。另在测量窗口后复核了事务提交、主动异常回滚和唯一冲突回滚，两版均通过。

同期 HTTP 网页入口的最高观测分别为 103,204,707 和 108,202,736 字节，来自 `workersInvocationsAdaptive` 的对应部署版本。账本补测通过；评估整体架构时仍须单独考虑网页入口的内存余量。此次交易使用固定行情与合成账户，覆盖实例首次和连续交易，全天运行还需另行验证。

三个临时 Worker 与两个 SQLite DO 命名空间已清理，云端回读清单与测前逐项相同，均为 4 个原有 Worker、0 个命名空间。本地私有证据位于 `.omo/ledger-compare/`，其中 `pairs.jsonl` 为成对交易回执，`combined-metrics.json` 与 `ledger-metrics.json` 为内存数据，两个对应的 `*-tail.jsonl` 为逐笔计时，`before.json` 与 `after.json` 为清理对照。

## 首轮云端实测

| 项目 | 实际观察 |
| --- | --- |
| Python 应用入口 | 发布 FastAPI、Pydantic 和 AnyIO，在受保护的 HTTP 路由实际返回 Pydantic 模型。部署包压缩后约 2.48 MiB。 |
| SQLite 事务 | 在 SQLite 型 Durable Object 中，从 Python 调用 `transactionSync` 提交并读回原值。分别在插入后主动抛错、在第二条插入触发唯一冲突，只保留应提交的一条记录。 |
| 时钟与时区 | UTC 时间、UUID v4、日志调用及跨网络等待的单调时间均可用。基础 Python 运行时找不到三个市场的时区；加入 `tzdata` 后，上海和香港冬夏 UTC+8，纽约冬季 UTC−5、夏季 UTC−4。 |
| 行情读取 | 选用异步预取。在一个云端请求内读取八个固定公开端点，八项均返回 HTTP 200 且命中各自预期的内容特征。应用级行情缓存及失败处理留给后续阶段。 |
| 美股日线 | 通过私有服务绑定调用独立的 QuickJS/Wasm Worker。本机使用仓库原有的 QuickJS 解码实现。最终版本对 20 只公开样本逐只核对 SDK、原始日线与近 252 条解码结果的字节摘要，20/20 全部相同。原始行情及供应商 SDK 均未入库。 |
| 闹钟异常 | 第一次闹钟写入事件，先设定 45 秒后的新闹钟，再抛出未捕获异常。观测到两次执行相隔 45,001 毫秒，随后无待执行闹钟。这次没有观察到单独的额外重试。 |
| 完整交易处理 | 10,548 字节的合成轮次、200 条合成目录，买入 100 股后有一笔持仓、两条资金流水。现金 998,999.50，快照总资产 999,999.50，成交、费用、完整快照与后台心跳断言均通过。 |
| 性能与内存 | 两个有完整平台跟踪的成功样本中，DO 处理 CPU 分别为 43、32 毫秒，经过时间分别为 66、58 毫秒。对应入口请求经过 84、73 毫秒。这两次 DO 处理均低于 CPU 5 秒和经过时间 30 秒。交易实例内存最高观测到 116.00 MB。 |

## 如何理解这些数字

撮合样本调用当前仓库的 `Worker.tick`、`Engine.process`、记账、估值、每日快照与心跳代码。时钟、证券目录、交易日窗口和价格按已知输入构造，SQLite 存储使用云端 DO。为测单次处理，样本把同步部分包在一次事务里。真实行情耗时单独测试；异常重启后的逐笔重放、长时间无人值守、完整应用迁移与正式切换都留待后续。

内存来自 Cloudflare GraphQL 中最终 Python 入口版本的 `max.memoryUsageBytes`，上述读数覆盖当时已入表的 34 次请求。该值是平台观测到的最大值。合成交易所在 DO 的 Python/Wasm 线性内存从 45,350,912 字节升至 54,460,416 字节；平台指标延迟到达后，按脚本名与命名空间核对了 DO 整实例内存。北京时间 07:01、07:02、07:03 三个分钟窗口分别观测到 115,998,499、110,575,603、109,615,930 字节。这些值反映测试窗口中的实例用量。入口与 DO 是不同实例，不能相加，也不能用 Wasm 线性内存代替整个实例的峰值。免费入口的 CPU 和 DO 的 CPU 使用不同限额，成功调用不代表已证明全天持续运行。详见 [Workers 指标](https://developers.cloudflare.com/workers/observability/metrics-and-analytics/) 与 [Durable Objects 限额](https://developers.cloudflare.com/durable-objects/platform/limits/)。

## 清理和复现

运行前账号有 4 个 Worker、0 个 DO 命名空间。本轮创建 Python 入口、仅通过服务绑定访问的 JS 解码器和 1 个 SQLite 型 DO 命名空间。清理后重新读取资源列表，恢复为 4 个 Worker、0 个 DO 命名空间，两个临时 Worker 均已消失。全程只用了合成业务数据和公开行情样本。分支仅含探测程序和文档。

探测程序位于 [probes/cloudflare-phase0](../probes/cloudflare-phase0/)。在隔离目录复现时，用 Python 3.12 或以上运行 `build_tick.py`，从当前仓库提取实际业务代码；运行 `prepare_config.py` 生成本轮独立资源名及本地请求凭据。在 `decoder/` 运行 `npm ci`，将 `node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.wasm` 复制为 `quickjs.wasm`，先用 `wrangler deploy -c wrangler.local.json` 发布解码器。然后回到探测目录，用 uv 0.13.4 或以上运行 `uvx --from workers-py==1.17.9 pywrangler deploy` 发布 Python 入口。

入口均需使用本地 `.env.probe-key` 作为 Bearer 凭据发送 POST。先检查 `/framework`、`/transactions`、`/runtime`、`/sources`；用 `/arm` 触发闹钟，并用 `/events` 读回；每次性能测量先调 `/prepare` 再调 `/tick`。比对脚本 `check_daily.py` 在项目后端 Python 环境下运行，使用 `PYTHONPATH` 指向仓库的 `backend`，从本地环境读取 `PROBE_URL` 和 `PROBE_CREDENTIAL`，唯一必填的位置参数是本地结果文件路径。结束后仅删除本轮生成的两个 Worker，并回读 Workers 及 DO 命名空间列表。

本次云端原始回执、脱敏的执行计时和清理前后列表保存在本工作区私有目录 `.omo/phase0/`。正式账本、访问凭据和完整账号清单均不随分支交付。

## 复现账本拆分对照

在仓库根目录用 Python 3.14 运行 `python3.14 probes/cloudflare-phase0/prepare_comparison.py .omo/ledger-comparison-new`。脚本在新目录生成三个独立配置。用上一节的 pywrangler 部署命令依次发布 `ledger`（私有账本）、`combined`（原架构）和 `gateway`（拆分后的网页入口）。两边共用同一份账本、合成样本与业务代码，网页入口使用相同的 FastAPI 路由与 Bearer 鉴权。拆分后的网页入口通过 DO 绑定调用私有账本。每次复现使用新资源名和新命名空间。

对 `combined` 和 `gateway` 各自的部署地址成对发送 POST，请求使用 `User-Agent: StockMock-Phase0`，Bearer 凭据从生成目录的 `.env.probe-key` 读取。每组先用 `/prepare` 重置相同的合成账户，再用 `/tick` 完成交易。对比逐笔回执，以 `instance_tick` 区分实例首次和连续交易，以 `fastapi_loaded` 核对实际加载情况。可在测量前对 `combined`、`ledger` 开启 `wrangler tail --format json`，记录 `LedgerProbe.measure_tick` 的 CPU 和经过时间。

在 Cloudflare GraphQL 中，用 `durableObjectsInvocationsAdaptiveGroups` 核对脚本、部署版本、SQLite 命名空间和交易分钟。按各自的命名空间与相同的起止时间，读取 `durableObjectsPeriodicGroups.max.memoryUsageBytes`。等交易分钟均有平台观测后取最大值，以 1 MB = 1,000,000 字节换算。结束后依次删除本次的 `gateway`、`combined`、`ledger`，并将账号的 Worker、DO 命名空间清单与运行前逐项比对。
