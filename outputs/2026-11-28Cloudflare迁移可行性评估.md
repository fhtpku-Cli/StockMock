# Cloudflare 整体迁移可行性评估（2026-11-28）

本人询问能否把服务整体搬到 Cloudflare，免去 Tailscale 访问。本次只读查看账号、查官方定价，并经本人允许部署一次临时探测 Worker（测完已删除）。未购买服务、未改动账号其他资源。

## 账号现状

- 通过本机已登录的 wrangler 查看：账号具备 Workers、D1、Durable Objects、Containers、Queues 等写权限；有免费子域 `personal-knowledge.workers.dev`；未托管域名。
- 已有 4 个 Workers、4 个 D1 属于另一个项目（remember-*），本次未触碰。
- Workers 套餐：**Free（$0）**，每次请求最多 10 ms CPU，不足以运行本服务。Workers Paid 为 $5/月起，含 1000 万请求、单次最多 5 分钟 CPU，Containers 也需 Paid。

## 行情可达性实测

临时 Worker `stockmock-probe-tmp` 在 Cloudflare 圣何塞（SJC）机房连续两次请求服务实际使用的 8 个端点，全部 HTTP 200 且内容为真实行情：腾讯 A 股/美股快照、腾讯日线、新浪 A 股/美股 5 分钟线、新浪美股日线及解码 SDK、Frankfurter 汇率；单次约 0.3–2.7 秒。测后已删除，账号 Workers 列表恢复为原 4 个。

不可迁移：港股 5 分钟线来自本机 Futu OpenD（本人账号登录的本地网关），云端无法访问。港股交易本就暂缓，迁移后港股分时需另找来源或暂停显示。

## 方案与成本

| 方案 | 做法 | 主要难点 | 月成本 |
| --- | --- | --- | --- |
| A. Containers | 现有程序打包成容器 | 容器休眠或重启后磁盘清空，SQLite 账本不能留在容器内，需改存 D1 / Durable Objects；D1 不支持现有的交互式事务；后台每分钟运行需容器常驻 | 约 $12–15 |
| B. Python Workers + Durable Objects + Cron | Durable Objects 自带 SQLite 且支持事务，最接近现有账本；后台改为每分钟定时任务 | 存储层、行情请求、后台、登录改写；pandas/exchange_calendars 在 Workers Python 环境的可用性未验证，可改为构建时预生成交易日历表以避开运行时依赖 | 约 $5（大概率在套餐内） |

两种方案都需要：本人开通 Workers Paid；对外部署前独立验证登录与数据归属；正式账本迁移须新旧并行核对后再切换，本机版本保留作备用。

## 结论

行情侧可行，主要成本在改写（估 15–30 人日）和每月 $5 起的费用。若迁移，推荐方案 B，先写详案并独立复核，再由本人决定开通付费与开发。
