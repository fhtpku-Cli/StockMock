# 云端行情接入

私有 JavaScript Worker 通过 HTTPS 读取项目已使用的行情来源，执行限长、超时和重定向检查。美国日线由同一 Worker 中的 QuickJS/Wasm 解码。Python 沿用本机的字节解析器和成交区间校验；香港估值沿用腾讯快照，港股五分钟区间返回 `futu_not_configured`。

在此目录运行 `npm ci` 安装锁定依赖。Wrangler 构建时从已安装的包复制 Wasm。测试环境配置关闭公网入口和版本预览。Python 账本服务需要名为 `MARKETDATA` 的 service binding，目标是对应环境的私有行情 Worker。把同目录的 `bridge.py` 加入 Python 打包目录即可使用。

```python
from bridge import market_source
from app.marketdata import MarketDataClient

trade_source = market_source(self.env.MARKETDATA)
trade_client = MarketDataClient(trade_source)
intervals = await trade_source.prepare(lambda: trade_client.intraday(symbol))
```

交易、展示、计划分别创建一组来源和客户端。每次 `prepare` 只传入可重复执行的只读行情操作，在需要网络或解码时等待后重读。先准备行情，再执行订单写入、成交或调度。需要强制刷新日线时，向 `history` 传入与正式业务读取相同的 `retrieved_not_before`。未准备的同步行情读取返回 `market_data_not_prepared`，调用方按原业务错误路径处理。

私有 `POST /read` 接收 `url` 和 `limit`，成功时返回原始二进制。普通行情限 1 MB，证券发现限 2 MB。私有 `POST /decode` 接收 Python 已验证并提取的 `script`，成功时返回日线 JSON。两者失败时返回含稳定错误码 `code` 和原因 `detail` 的 JSON。
