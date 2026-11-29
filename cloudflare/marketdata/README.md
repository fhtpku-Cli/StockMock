# 云端行情接入

私有 JavaScript Worker 通过 HTTPS 读取项目已使用的行情来源，执行限长、超时和重定向检查。美国日线由同一 Worker 中的 QuickJS/Wasm 解码。Python 沿用本机的字节解析器和成交区间校验；香港估值沿用腾讯快照，港股五分钟区间返回 `futu_not_configured`。

在此目录运行 `npm ci` 安装锁定依赖。Wrangler 构建时从已安装的包复制 Wasm。测试环境配置关闭公网入口和版本预览。Python 账本服务需要名为 `MARKETDATA` 的 service binding，目标是对应环境的私有行情 Worker。把同目录的 `bridge.py` 加入 Python 打包目录即可使用。

```python
from bridge import market_source
from app.marketdata import MarketDataClient

trade_client = MarketDataClient(market_source(self.env.MARKETDATA))
display_client = MarketDataClient(market_source(self.env.MARKETDATA))
plan_client = MarketDataClient(market_source(self.env.MARKETDATA))
```

把三个客户端分别交给交易、展示和计划。大多数调用可沿用原同步业务代码。每次缺少行情，Pyodide 的 `run_sync` 只挂起当前调用，等待异步取得该条原始响应或解码结果。请求、游标更新和账本写入均按原顺序执行一次。交易委托按已有幂等记录判断是否需要行情，计划沿用持久游标选取本批标的，启用和搜索按已经取得的候选继续核验。已知回滚、超时和数据源错误继续走原有的业务处理。

所有 `DurableStore.atomic` 和 `snapshot` 回调都应以 `with ledger_callback():` 标记同步账本区间。期间出现冷缓存会立即抛出异常，使写操作回滚；热缓存可直接读取。需要主动预取时可使用 `await source.prepare(lambda: client.intraday(symbol))`，传入仅含只读行情的函数。普通 CPython 和没有配置等待函数的环境仍使用显式预取。

私有 `POST /read` 接收 `url` 和 `limit`，成功时返回原始二进制。普通行情限 1 MB，证券发现限 2 MB。私有 `POST /decode` 接收 Python 已验证并提取的 `script`，成功时返回日线 JSON。两者失败时返回含稳定错误码 `code` 和原因 `detail` 的 JSON。
