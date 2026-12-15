# Cloudflare 整体迁移详案独立复核报告

## 结论：有条件通过

详案抓到了主要改造范围，也把事务回调、同步取数和原生解码等核心未知项放进阶段 0 验证，整体方向可以继续评估。**当前版本不宜据此直接进入开发或迁移**：事务适配可能改变账本语义，后台失败处理与 DO 闹钟重试规则尚未闭合，现有代码还有文件系统、同步网络、线程同步和日历调用面等兼容问题；逐行迁移和回退步骤也需要补成可执行方案。

建议先修订详案、明确阶段 0 的授权与数据边界，再由本人决定是否开展该阶段。此结论只针对方案审查，不构成开通付费、上传账户数据或部署云端服务的授权。

## 阻塞

1. **事务适配不能按 39 处机械替换；必须先证明业务原子性、回滚与唯一约束行为不变。**  
   [详案 4.1 节](/Users/fuhaotian/Documents/ChatGPT/StockMock/outputs/Cloudflare整体迁移详案.md:46)提出 `Store.atomic(fn)`，而 [storage.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/storage.py:67) 的本地 `transaction()` 使用 `BEGIN IMMEDIATE`，靠 SQLite 连接上下文提交或回滚。业务代码中有 39 处 `transaction()` 调用；`read_transaction()` 被 [worker.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/worker.py:152) 和 [episodes.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/episodes.py:480) 使用。另有 [trading_routes.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/trading_routes.py:170) 绕过 `Store` 直接打开只读 SQLite 连接并执行 `BEGIN`。因此“把 39 处改为回调写法”不足以覆盖所有存储路径。

   Cloudflare 官方 [SQLite Storage API](https://developers.cloudflare.com/durable-objects/api/sql-storage/)说明 `sql.exec()` 不能执行 `BEGIN TRANSACTION` 或 `SAVEPOINT`，应使用存储事务 API；同页列出 `transactionSync()`，但没有直接的 Python 调用示例。Python Workers FFI 允许访问 JavaScript 对象，但不等于已经证明 Python 回调可按预期调用 `transactionSync()`。详案把它列为阶段 0 待验证是恰当的；在验证通过前，不应认定 `DurableStore` 可实现或将调用点视为机械重构。

   **建议：**先补一份事务语义清单，逐类列出“读后写”“重复请求”“唯一冲突”“部分异常”“只读一致快照”的现有行为与预期云端行为；明确异常类型映射、提交边界、SQL 结果游标和隔离语义。用不含真实账户信息的测试数据验证事务正常提交、回滚和冲突分支，再确定适配方案。对 `trading_routes.py` 的直连数据库读取及两个 `read_transaction()` 调用分别设计替代实现。

2. **闹钟失败策略可能让处理中断变成漏处理，当前“捕获全部异常”与平台重试相冲突。**  
   [详案 4.2 节](/Users/fuhaotian/Documents/ChatGPT/StockMock/outputs/Cloudflare整体迁移详案.md:55)计划捕获全部异常以避免闹钟重试，并在处理结束前设置下一个闹钟。[Cloudflare Alarms 文档](https://developers.cloudflare.com/durable-objects/api/alarms/)说明：每个 DO 同时只能有一个闹钟；执行是至少一次；未捕获异常会自动重试，采用指数退避，最多 6 次。异常如果被捕获，平台不会因此重试。若先处理数据、部分处理后遇错，再捕获异常并安排下一轮，当前这轮的交易或计划工作可能延后；如果在提交后遇到返回或调度异常，至少一次执行也可能重复触发逻辑。事务和唯一约束能降低部分重复写入风险，却不能自动证明整轮 `tick()` 可安全重放。

   详案还计划每 5 分钟用 Cron 检查闹钟是否存在。Cron 由 Worker `scheduled()` handler 触发，不是 DO 内部的多闹钟机制；[Cron 文档](https://developers.cloudflare.com/workers/configuration/cron-triggers/)还说明配置传播可需数分钟、最长 15 分钟，期间触发可能漏过。详案需说明 Cron 如何通过绑定触达 DO、如何处理检查时正在运行的 alarm，以及如何避免补设闹钟造成重复或覆盖。

   **建议：**定义失败后的持久状态、重试边界、订单处理幂等依据、心跳推进条件和下一次闹钟设定顺序；区分可恢复异常和必须中止异常。明确 alarm handler 在“全部成功”“部分成功”“完全失败”三种情况下如何记录与调度。为 Cron 兜底写出可观测的检测条件和竞态处理，不把“捕获异常”当作消除重试风险的充分措施。

3. **20 分钟行情失败计时不能只把 `failed_since` 写入数据库。**  
   当前 [worker.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/worker.py:181) 中，`failed_since`、`last_tick`、`failures` 和 `view` 都是进程内状态。`tick()` 会在距离上次运行超过 5 分钟或时钟倒退时清空失败起始时间（188–191 行），也会按当前活动订单证券清除不再活动证券的失败记录（200 行）。云端重启后若直接恢复 `failed_since`，可能改变现有“中断后重新计时”的语义；若不恢复，则会重置 20 分钟保护。与此同时，项目规则要求继续保留 20 分钟新单/提示保护和旧单终态的数据不足超时规则，见 [AGENTS.md](/Users/fuhaotian/Documents/ChatGPT/StockMock/AGENTS.md:32)。

   **建议：**明确 Cloudflare 重启、服务部署、行情断连、处理耗时超阈值和时钟倒退时，20 分钟规则分别从何时起算。将持久化字段与恢复策略写清楚，并在测试标准中加入“重启前后跨 20 分钟阈值”的场景。验收不能只检查字段已落库，必须验证订单终态和保护窗口与现行规则相符。

4. **“本机 + 云端并行比对成交”需要使用同一行情输入，否则结果差异无法解释。**  
   [详案阶段 4](/Users/fuhaotian/Documents/ChatGPT/StockMock/outputs/Cloudflare整体迁移详案.md:103)计划导入正式账本副本，并在有活动委托时并行运行 1–2 个交易日。但两个环境各自获取行情，可能拿到不同响应时间、缓存内容和失败结果；仅按时间并行无法判断成交差异来自迁移缺陷还是行情样本不同。候选 A 股 2027 日历也不能假定已经可用于正式规则：[AGENTS.md](/Users/fuhaotian/Documents/ChatGPT/StockMock/AGENTS.md:16)记录其仍待上交所正式通知核对。

   **建议：**先记录完整、带来源与取得时间的同一组真实行情输入，再将相同输入分别送入本机和 staging 的纯业务处理路径，对比逐步账本结果、订单状态和超时处理。正式日期范围使用当前已批准日历；跨年覆盖只有在满足项目日历审批条件后纳入。

5. **阶段 0 拟使用正式账本副本部署到账号，需先补数据授权与安全边界。**  
   [详案阶段 0](/Users/fuhaotian/Documents/ChatGPT/StockMock/outputs/Cloudflare整体迁移详案.md:99)拟部署临时 Python Worker + DO，并用“正式账本副本”测内存、tick 和事务。项目 [AGENTS.md](/Users/fuhaotian/Documents/ChatGPT/StockMock/AGENTS.md:8)规定不购买服务、不上传个人数据库或密钥，外部部署前需独立验证登录与数据归属。当前复核请求明确要求不部署、不调用 Cloudflare 写操作；本次没有执行任何账号操作。

   **建议：**阶段 0 默认使用合成或去标识化数据，禁止把正式账本复制到外部环境。若后续阶段确需使用正式数据副本，应先明确授权、最小化字段、传输与清除方式，并把清除结果作为验收证据。首次对外部署前先完成登录、未登录访问和数据归属的独立验证。

## 应改

1. **修正表数量说明，并补全 SQLite 接口依赖清单。**  
   [详案 2 节](/Users/fuhaotian/Documents/ChatGPT/StockMock/outputs/Cloudflare整体迁移详案.md:15)称核心轮次表之外另有 11 张表。代码中 [storage.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/storage.py:33) 创建 `rounds` 和七张附加表；[plan_schema.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/plan_schema.py:9) 另创建四张表，合计 12 张表。迁移说明宜写成“共 12 张业务表，另有索引”，避免把“另有 11 张表”误读为数据库总表数。

   **建议：**按实际 schema 列出 12 张表和所有索引。迁移适配审查还应搜索 `sqlite3.connect`、`execute` 返回值、`fetchone/fetchall`、`IntegrityError` 捕获及任何 `rowcount`/`lastrowid` 用法，逐项验证 Durable Object SQL 适配层是否满足调用方预期。SQLite 结果不能只实现 `execute().fetchone()/fetchall()` 就视为兼容。

2. **将 `PlanWorker.cursor` 和并发协调语义纳入改造设计。**  
   [plan_worker.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/plan_worker.py:24) 保存内存轮询游标，每轮最多检查 16 个计划（40–42 行）；对象重启会把游标清零，改变批次扫描顺序和延迟。[activated_registry.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/activated_registry.py:24) 使用 `threading.Lock` 和 `Future` 合并对同一证券的并发核验；其 `pending.result()` 会同步等待。行情客户端也用锁包住缓存和网络访问，[marketdata.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/marketdata.py:50)。

   **建议：**逐项说明 `WorkerView`、`PlanWorker.cursor`、行情缓存、`ValuationCache` 和 `ActivatedRegistry` 在重启后是恢复、重建还是允许丢弃。对于 `Lock`/`Future`，基于单线程执行模型重写并发去重逻辑，或在实际 Python Workers 环境验证不会阻塞需要完成该 Future 的调用；不要直接照搬线程互斥代码。

3. **扩充 Pyodide/Workers 兼容性清单，特别检查文件系统和同步网络。**  
   [详案 2–4 节](/Users/fuhaotian/Documents/ChatGPT/StockMock/outputs/Cloudflare整体迁移详案.md:17)已经注意到线程、`httpx2`、Futu、`quickjs` 和交易日历依赖。代码还使用：

   - 本地 SQLite 路径创建目录、`Path.resolve()` 和只读 URI：[storage.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/storage.py:26)、[trading_routes.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/trading_routes.py:170)。
   - `Path(__file__)` 定位并挂载前端资源：[main.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/main.py:126)。
   - 从环境变量读取证券规则文件：[instrument_registry.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/instrument_registry.py:79)。
   - `socket` 创建本机连接的 Futu 实现：[marketdata_futu.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/marketdata_futu.py:79)。
   - `datetime.now(UTC)`、`ZoneInfo`、`time.monotonic()`、`uuid4` 与 `logging`。这些 API 不能仅按“Python 标准库”推定在 Pyodide/Workers 中表现与本机相同；其中 `time.monotonic()` 还用于行情缓存 TTL。

   [Cloudflare Python 包文档](https://developers.cloudflare.com/workers/languages/python/packages/)支持纯 Python、PyEmscripten 和 Pyodide 包，并明确说明 Wasm 包生态仍在早期阶段，部分依赖没有适用 wheel。当前依赖见 [pyproject.toml](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/pyproject.toml:5)：`exchange-calendars`、`httpx2`、`quickjs-ng`、FastAPI、Pydantic、AnyIO。`quickjs-ng` 是现有 Python 原生扩展路径，不能沿用原包；`httpx2` 还使用 HTTP/2、socket options、重试、缓存、1 MB 响应上限和错误缓存等行为（[marketdata.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/marketdata.py:91)）。

   **建议：**增加逐项兼容矩阵，记录“包是否有适用 wheel、运行时 API 是否支持、替代实现、行为验证方式”。特别列出本地磁盘、`sqlite3` 文件连接、线程、socket、同步 HTTP、前端静态文件和外部证券规则文件，不能把它们归入事务适配或取数器改造后就略过。

4. **日历表生成应覆盖所有依赖 `ExchangeCalendar` 的逻辑。**  
   详案 4.5 节提出预生成 CN/HK/US 表，方向合理，但替换范围不止 [calendar.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/calendar.py:6)：[market_session.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/market_session.py:28)、[worker.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/worker.py:44) 的中断市场判定、[views.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/views.py:66) 的行情时间校验都使用交易所日历、时区和会话数据。表中还需覆盖午休、提前收市、夏令时、日期覆盖范围与 A 股特殊规则。

   **建议：**把所有 `exchange_calendars` 引用列为迁移范围；为每个现有调用定义生成表字段和查表行为，逐日对照当前实现。表覆盖不足时继续提前拒绝交易，不能静默回退到通用工作日或假日推算。

5. **Access、环境变量和登录改造应补上受信任边界。**  
   [auth.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/auth.py:33) 的会话与限流记录当前都在内存；限流 IP 来自 `request.client.host`（64 行）。详案提出改为 `CF-Connecting-IP`，但只有请求确保经过 Cloudflare、且入口不能被绕过时，才能信任该头。应用目前对主机、来源、HTTPS 和响应头有显式规则，见 [security.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/security.py:23)；登录 Cookie 目前设置 HttpOnly、SameSite Strict、12 小时过期，见 [auth_routes.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/auth_routes.py:22)。

   **建议：**说明 Worker 是否只接受 Cloudflare 转发入口、如何限制或拒绝非可信访问、如何解析真实 IP；不要在可伪造的开放入口直接信任转发头。补充会话哈希的登出、过期清理、唯一约束和并发行为，以及 Origin 缺失请求的处理规则。部署检查覆盖 cookie 属性、未登录 401、登录和数据归属。

6. **静态资源路由应明确 API 优先规则和发布版本错配处理。**  
   [详案架构图](/Users/fuhaotian/Documents/ChatGPT/StockMock/outputs/Cloudflare整体迁移详案.md:26)把 `/api/*` 和前端静态资源交由同一 Worker 入口，但没有明确 `run_worker_first` 与 SPA fallback 的配置。Cloudflare [Static Assets 文档](https://developers.cloudflare.com/workers/static-assets/)说明默认会优先直接返回匹配的静态文件，`run_worker_first` 可用于让指定路径先经过 Worker；静态资源版本切换也存在不同版本 HTML 与 JS 暂时交错的情况。

   **建议：**列明 `/api/*` 由 Worker 处理、其他路径由静态资源处理的配置与 404/SPA fallback 行为；加入发布期间资源版本错配的验收。采用 `run_worker_first` 的路径应计入 Worker 请求，而非按免费静态资源估算。

7. **成本表没有覆盖完整 DO 用量口径，且 `$0` 是预估而非保证。**  
   [详案成本表](/Users/fuhaotian/Documents/ChatGPT/StockMock/outputs/Cloudflare整体迁移详案.md:109)称 DO 预计 `$0`，理由是每月约 4.3 万次闹钟、远低于请求与存储额度。这个请求量估算与每分钟单个 alarm 大致相符；但 [Durable Objects 定价文档](https://developers.cloudflare.com/durable-objects/platform/pricing/)还分别计入活跃时长、SQLite 行读写与存储。一个 alarm 完成时再设置下一闹钟，也会产生存储写入计量。Workers Paid 的 `$5/月` 包含额度而非全量服务永远封顶，详见 [Workers 定价](https://developers.cloudflare.com/workers/platform/pricing/)。

   **建议：**按目前的计划数量、活跃委托、每次行情请求、每次 SQL 查询行数和 alarm 执行时间估算月度用量，分别列出 DO 请求、活跃时长、读写行数和 SQL 存储，并注明实际账单以使用量为准。Workers Free 的 10 ms CPU 限制、Paid 单次最多 5 分钟及 128 MB 内存见 [Workers 限制](https://developers.cloudflare.com/workers/platform/limits/)；阶段 0 同时记录 CPU、墙钟耗时和内存，而不只测 tick CPU。

8. **阶段放行条件还不够可度量，超出阶段 0 的目标没有分场景阈值。**  
   [详案阶段表](/Users/fuhaotian/Documents/ChatGPT/StockMock/outputs/Cloudflare整体迁移详案.md:95)为阶段 0 给出了内存、CPU、事务回滚和行情解码目标，这一点有用；但“本机全量回归”“核心路由跑通”“安全复核全部通过”“并行期成交一致或差异有明确解释”等仍缺少具体用例和证据要求。

   **建议：**每个阶段列出需覆盖的路由、输入场景、负向结果和持久化核对项；写明阈值如何测量、数据集范围、由谁独立验收以及失败时的停止条件。金额与账本验收必须继续使用精确十进制或整型最小单位，不能转为 JavaScript 浮点数。

## 建议

1. **将 PITR 与独立备份分开描述，并补上可操作的恢复演练。**  
   [详案 4.7 节](/Users/fuhaotian/Documents/ChatGPT/StockMock/outputs/Cloudflare整体迁移详案.md:85)写明 30 天时间点恢复并提出定期导出，但 R2 导出是可选，日常本机导出的频率、保留周期和恢复验收没有明确。[Cloudflare DO SQLite 存储文档](https://developers.cloudflare.com/durable-objects/best-practices/access-durable-objects-storage/)确认 SQLite-backed DO 支持恢复过去 30 天内任意时间点；这不能替代独立副本和恢复演练。

   **建议：**定义定期导出的地点、频率、加密、保留周期、下载和恢复方法，安排独立恢复演练并核对 12 张表及索引。明确 PITR 的适用后端和本地开发不具备相同恢复能力。

2. **让正式回退成为有明确写入截止点的流程。**  
   [详案 4.7 节](/Users/fuhaotian/Documents/ChatGPT/StockMock/outputs/Cloudflare整体迁移详案.md:87)提出从云端导出后导入本机，但没有写明回退开始前如何停止云端写入，也没有说明切回时如何避免本机落后于云端最后一笔账本变更。

   **建议：**写清楚切换写入权、停止入口、最终导出、导入验证和重新开放入口的顺序；在回退前后确认只有一个可写账本。回退完成后比对最后一笔操作及余额、委托状态。

3. **明确港股分时降级时计划功能的具体表现。**  
   [详案 4.8 节](/Users/fuhaotian/Documents/ChatGPT/StockMock/outputs/Cloudflare整体迁移详案.md:91)指出 Futu OpenD 无法随服务迁移，且不采用替代数据；该边界符合项目“不静默改用假行情”规则。[marketdata.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/marketdata.py:122) 的港股快照与 5 分钟分时使用不同来源，不能由 Futu 不可迁移推出所有港股行情都不可用。

   **建议：**保留“腾讯港股快照”与“Futu 港股分时”的来源区别，并逐路由核实分时不可用时计划观察、到价提醒和资产页面给出的状态提示，不产生缺数据下的错误提醒。

4. **比较替代方案时，将“是否必须关 Mac”作为主要取舍。**  
   详案的目标同时要求摆脱 Mac、摆脱 Tailscale，见 [详案第 1 节](/Users/fuhaotian/Documents/ChatGPT/StockMock/outputs/Cloudflare整体迁移详案.md:5)。如果首要需求只是从其他设备安全访问，保留现有本机程序并通过隧道访问改动较少，但 Mac 关机仍不可用；若必须 Mac 关机后服务继续运行，才需要把常驻服务和数据库迁到其他常开环境。

   - **保留本机 + Tunnel/Access：**最大程度复用 FastAPI、SQLite、线程和 Futu；代码与账本迁移风险最低。代价是 Mac 或另一台本机设备必须常开，仍依赖家庭网络与供电。
   - **Cloudflare Containers：**比 Python Workers 更适合保留普通 Python 进程、文件路径和线程模型，但容器计算本身不能当作可靠的 SQLite 账本备份或单独的持久数据库方案；仍需设计持久化存储、备份和后台调度，成本与运维会增加。详案背景评估已把这一方案估为约 `$12–15/月`，应视为粗略估算而非报价。
   - **TypeScript + Workers + DO：**可减少 Python/Pyodide 包和标准库适配问题，也能直接使用 Cloudflare DO API；但需要重写 FastAPI 路由、Pydantic 校验、交易规则和数据层。记账精确性、错误分支、日历与 20 分钟保护都要重新证明，短期不一定比保留 Python 更稳。

   **建议：**在正式开发前，先由本人确定“Mac 关机后仍须在线”是否为硬要求。若不是，保留本机并改善安全访问更简单；若是，再比较 Containers 与 Python Workers/DO，并把持续成本、账本备份和回退复杂度一起评估。

## 已核实无误的要点

- [worker.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/worker.py:250) 和 [plan_worker.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/plan_worker.py:63) 都有 AnyIO 线程循环与 60 秒等待；后台改造确实不能只换定时器。
- [marketdata.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/marketdata.py:12) 使用 `httpx2`、HTTP/2、socket options 和带缓存的同步取数；[marketdata_futu.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/marketdata_futu.py:79) 连接本机 `127.0.0.1` 的 Futu OpenD，不能原样移到云端。
- [marketdata_daily.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/marketdata_daily.py:10) 使用 `quickjs-ng`，并对执行设置 32 MiB 内存与 0.5 秒时间限制；此扩展不能直接假定可在 Pyodide 中工作。
- [calendar.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/calendar.py:6) 运行时依赖 `exchange_calendars`；在边缘运行时预生成纯数据表是合理候选，但必须覆盖完整调用面和现行规则。
- [auth.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/auth.py:33) 的会话与限流记录存在进程内存中；把持久化和 IP 信任边界纳入迁移设计是必要的。
- [views.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/views.py:119) 的估值缓存和 [activated_registry.py](/Users/fuhaotian/Documents/ChatGPT/StockMock/backend/app/activated_registry.py:24) 的锁、Future 均是进程内并发机制；其中缓存可丢弃，但证券核验的合并行为要重新设计。
- Cloudflare Python Workers 已 GA：官方 [GA 公告](https://blog.cloudflare.com/python-workers-ga/)明确宣布于 2026-09-21 GA。官方 [Python Workers 概览](https://developers.cloudflare.com/workers/languages/python/)列出 FastAPI 与 Pydantic 等框架/包；支持范围仍受 Pyodide、Wasm wheels 和单个依赖兼容性约束，不能视为任意 PyPI 包都能运行。
- Python Workers 官方使用 Pyodide/WebAssembly 并在部署时对初始化状态做快照以优化启动；[工作方式文档](https://developers.cloudflare.com/workers/languages/python/how-python-workers-work/)不支持“必然每次冷启动都从头导入所有依赖”这一说法，但也不保证固定冷启动耗时。
- Workers 官方当前限制为 Free 每次 10 ms CPU、Paid 单次最高 5 分钟、每 isolate 128 MB 内存、Worker 大小 64 MiB；见[平台限制](https://developers.cloudflare.com/workers/platform/limits/)。这些上限不代表现有全部依赖或事务适配都能在该环境运行。
- SQLite-backed DO 具备 SQL API 与 30 天 PITR；官方[SQL 存储文档](https://developers.cloudflare.com/durable-objects/api/sql-storage/)说明 `sql.exec()` 不接受 `BEGIN TRANSACTION` / `SAVEPOINT`，应使用 DO 事务 API。Python 文档展示了 SQL 接口使用，但没有直接示例证明 Python 可调用 `transactionSync()`，详案把它留作阶段 0 待验证是合理的。
- Cloudflare Alarm 为至少一次执行，异常时最多自动重试 6 次；每个 DO 同时只有一个闹钟。[官方 Alarm 文档](https://developers.cloudflare.com/durable-objects/api/alarms/)支持这些语义。
- Cron 使用 UTC 的 `scheduled()` handler；[官方 Cron 文档](https://developers.cloudflare.com/workers/configuration/cron-triggers/)说明配置传播可能延迟，不能当作严格准时的单一调度器。
- Cloudflare Static Assets 支持 `run_worker_first` 选择性运行 Worker；默认匹配到的资产可直接返回。[官方文档](https://developers.cloudflare.com/workers/static-assets/)。
- `workers.dev` 可与 Cloudflare Access 一起要求认证，但默认是公开 URL；见[官方 workers.dev 文档](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)。详案已谨慎把 Access 免费额度和付款方式标为待本人核实，这比写死人数额度准确。
- Workers Paid 最低 `$5/月/账号`；DO 可在 Free 和 Paid 计划使用，DO 请求、活跃时长和 SQLite 行读写分别计量，详情见[Workers 定价](https://developers.cloudflare.com/workers/platform/pricing/)与[DO 定价](https://developers.cloudflare.com/durable-objects/platform/pricing/)。详案的 `$5 起、DO 预计低于额度` 只能作为初步估算，应按真实 alarm 与 SQL 用量复核。
- 本方案必须继续遵守项目规则：行情失败明确报错，不静默换假数据；金额保持精确十进制或整型最小单位；外部部署前独立验证登录与数据归属；不购买服务或开通账号，除非本人之后另行决定。
