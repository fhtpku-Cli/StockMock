# 原后端请求与 TypeScript 账本逐项对照

在真实 Python 测试运行期间记录合成账户、请求、行情夹具、时钟及响应，再交给本机 workerd。请求实际经过生产网页入口和账本的 `Ledger.fetch`，账本使用 SQLite Durable Object。每次比较 HTTP 状态、JSON 全字段或 CSV 完整文本，以及写前和写后导出的 12 张业务表、原始行序与索引。新建的随机标识按关联关系一一匹配，包含公司行动流水文字引用的调整编号；原输入中的标识保持原值。时刻按 UTC 微秒对齐。金额文本保留有效位数和尾零。

测试夹具提供行情、后台状态和当前时间。并发用例在原行情等待结束、SQLite 实际取得写事务时记录外部已提交的状态，向 workerd 重现该顺序。健康接口用例让真实后台快照写在健康请求的核账区间之前或之后完成，以免其独立写入被归给只读请求。原来的跨午夜等待测试另外传入请求开始时间和事务取得时间。该用例在提交 `4503d2c` 上重现错误入账，提交 `7045cf0` 起返回 `409 review_conflict`，全部业务表维持原样。针对仅含历史轮次的原测试，探针直接还原其 SQLite 行，正式导入仍要求恰有一个活动轮次。

## 验证范围

| 测试组 | 运行环境和结果 |
|---|---|
| 原后端 1,836 项 | CPython、FastAPI、原 SQLite 与原测试断言全部通过。包含原生线程、HTTP、日历、市场解析和纯函数。 |
| 旧 Python 云适配 1,811 项 | 提交 `a031178` 的本机 Pyodide/workerd，1,811 项通过，510 项实际进入账本读写回调。其余 25 项的原平台限制与对应实验见迁移工作区 `.omo/evidence/durable-cross-check/逐项映射.md`。 |
| TypeScript 交易核心 | 原 375 个 pytest 场景产生的 1,005 次下单、预览、数量、撤单、撮合及超时调用，真实本机 workerd 逐项相符。另有重叠的 53 次估值缓存预览，也逐项相符。证据为 TS 工作区 `.omo/evidence/ts-native-suite/receipt.log`。 |
| TypeScript 非交易 HTTP | 本轮 272 次，270 次完整响应与账本均一致，2 次访问地址错误均在入口被拒绝。Mac TrustedHost 返回 400 纯文本，云公网入口返回 403 和 `host_rejected`。这两次的 12 表相同。另有一次 405 用于检查归档只读。 |
| TypeScript 交易 HTTP | 额外取四个原测试的 14 个 HTTP 请求，全部相符。包括已启用证券预览与数量、提交、等待状态、撤单、读取已成交回执和近期结束列表。 |

这些组共享原测试与业务输入，不能相加为移植的 pytest 数。完整原断言套件运行于 CPython。对 TypeScript 所作的结论是下列路由的实际行为及已列场景的账本对照。额外未变更的隔离云端验证见迁移任务书。

## 核心路由验收

下列 **47 个已注册非交易路由均有实际成功的 2xx 请求**，同时核对业务结果与 12 表。下文省略共同的 `/api` 前缀。

| 业务 | 成功请求 |
|---|---|
| 资产、健康、汇率与持仓段 | GET `/portfolio`、`/health`、`/fx`、`/positions/{symbol}/episodes`；POST `/fx/convert`。资产实测包括不同偏移写入同一解锁时刻、微小持仓权重、行情过期与缓存。 |
| 公司行动 | GET `/adjustments`、`/rounds/{round_id}/adjustments`；POST `/adjustments`、`/adjustments/{action_id}/pay`。用原始输入实际登记应收、拆分、确认到账及重试。 |
| 计划及提醒 | GET `/plans`、`/plans/{plan_id}`、`/plans/{plan_id}/orders`、`/plans/export.csv`、`/alerts`、`/alerts/export.csv`；POST `/plans`、`/alerts/{alert_id}/read`；PUT `/plans/{plan_id}`。 |
| 日记与复盘 | GET `/journal`、`/journal/page`、`/reviews`、`/reviews/page`、`/reviews/export.csv`、`/reviews/{subject_type}/{subject_id}`、`/reviews/{subject_type}/{subject_id}/facts`；POST `/journal`、`/reviews/{subject_type}/{subject_id}/conclusions`。 |
| 轮次与归档 | GET `/rounds`、`/rounds/{round_id}`、`/rounds/{round_id}/orders`、`/rounds/{round_id}/journal`；POST `/rounds/reset`。 |
| 资金流水 | GET `/ledger`、`/ledger/page`、`/cash-statement`、`/export.csv`、`/ledger/export.csv`、`/rounds/{round_id}/ledger`、`/rounds/{round_id}/cash-statement`、`/rounds/{round_id}/export.csv`、`/rounds/{round_id}/ledger/export.csv`。 |
| 资产历史、区间回落 | GET `/snapshots`、`/snapshots/range`、`/snapshots/export.csv`、`/rounds/{round_id}/snapshots`、`/rounds/{round_id}/snapshots/range`、`/rounds/{round_id}/snapshots/export.csv`。 |

原 09 隔夜摘要对应近期结束委托，原 12 资产回落对应快照区间，原 04 清仓回看与后台中断分别对应持仓段和健康接口。上述记录覆盖后端数据。网页验收另留在 TS 工作区的 `.omo/evidence/ts-ui`。

其余 **20 个已注册路由** 的成功依据如下。

| 业务 | 成功请求与依据 |
|---|---|
| 交易 7 个 | POST `/orders/preview`、`/orders/size`、`/orders`、`/orders/{order_id}/cancel`，GET `/orders`、`/orders/receipts/{request_id}`、`/orders/recent-endings`。见本探针 `order-routes-result.jsonl` 的真实工作线程输出。 |
| 鉴权 3 个 | POST `/auth/login`、`/auth/logout`，GET `/auth/session`。真实 SQLite DO 集成测试覆盖登录、读取有效会话、登出和读回失效会话，见 `cloudflare/ledger-ts/tests/durable.mjs`。 |
| 市场与证券 10 个 | GET `/markets/{market}/session`、`/instruments/search`、`/instruments`、`/instruments/{symbol}`、`/instruments/{symbol}/quote`、`/instruments/{symbol}/history`、`/watchlist`；POST `/watchlist`、`/instruments/{symbol}/enable`；DELETE `/watchlist/{symbol}`。TS 工作区 `.omo/evidence/ts-instruments/compare-http.log` 保留实际 workerd 的成功请求、再次启用及逐字段比较。 |

## 在隔离工作区复跑

以下命令在仓库根执行，需要已安装后端锁定依赖、Node，以及 `cloudflare/ledger-ts` 的 npm 依赖。新建私有证据目录保存原测试的合成账本。探针只应在本机运行。

```sh
export ROOT="$PWD"
umask 077
mkdir -p "$ROOT/.omo/evidence"
export ROUTE_EVIDENCE=$(mktemp -d "$ROOT/.omo/evidence/ts-route-XXXXXXXX")
export PYTHONPATH="$ROOT/probes/ts-route-parity:$ROOT/cloudflare:$ROOT/backend"
cd "$ROOT/backend"
.venv/bin/python -m pytest -q -p cf_route_capture
ROUTE_CAPTURE_FILE=extra.jsonl .venv/bin/python -m pytest -q -p cf_route_capture -p extra \
  tests/test_personal.py tests/test_analysis_valuation.py -k 'dividend or receivable'
ROUTE_CAPTURE_FILE=extra.jsonl PAPER_ALLOWED_HOSTS=testserver .venv/bin/python "$ROOT/probes/ts-route-parity/extra.py"
ROUTE_CAPTURE_FILE=adjustments.jsonl PAPER_ALLOWED_HOSTS=testserver .venv/bin/python -m pytest -q -p cf_route_capture -p actions \
  tests/test_personal.py::test_receivable_counts_assets_but_is_not_spendable_and_payment_once \
  tests/test_personal.py::test_split_preserves_cost_and_awaits_post_action_price
.venv/bin/python -m pytest -q -p midnight \
  tests/test_review_edges.py::test_lock_wait_crosses_midnight_and_checks_time_after_acquiring_transaction
ROUTE_ONLY_ORDERS=1 ROUTE_CAPTURE_FILE=order-routes.jsonl .venv/bin/python -m pytest -q -p cf_route_capture \
  'tests/test_admission.py::test_new_security_http_worker_restart_sell[600000.SS]' \
  tests/test_waiting_view.py::test_trading_http_projects_waiting_but_archive_keeps_none \
  tests/test_order_receipts.py::test_receipt_requires_login_and_reads_latest_without_writing \
  tests/test_order_endings.py::test_authenticated_route_is_read_only_and_isolated_to_new_round
cd "$ROOT"
cat "$ROUTE_EVIDENCE"/{native,extra,adjustments,midnight}.jsonl > "$ROUTE_EVIDENCE/nontrading.jsonl"
node probes/ts-route-parity/run.cjs nontrading
node probes/ts-route-parity/run.cjs order-routes
```

`*-result.jsonl` 逐次记录原测试 ID、方法、路由、状态与差异。输出中的 `hostPolicy` 专列两端拒绝无效主机的响应差异，其他差异使进程退出失败。核账输入、响应和测试副本留在新建的本机私有目录。
