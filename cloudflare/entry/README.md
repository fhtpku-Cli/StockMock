# Cloudflare 网页入口

2026-12-21 已发布[工作台只读摘要](../../outputs/只读资产摘要接口.md#正式上线与回退)。正式入口 `stockmock` 的 `PUBLIC_ORIGIN` 为 `https://stockmock.personal-knowledge.workers.dev`，`LEDGER` 绑定到 `stockmock-ledger-ts-production` 的 `Ledger` 类。入口只转交摘要凭证，独立密钥仅配置在账本。入口 RPC 异常统一返回 503 和固定错误 `valuation_busy`，保留禁止缓存和安全响应头。

入口与 `frontend/dist` 同次发布。先在 `frontend` 执行 `bun run build`。测试配置关闭 workers.dev 和预览网址，`PUBLIC_ORIGIN` 的占位地址必须由具体环境替换为唯一的 HTTPS 来源。在本机运行 Wrangler 时，用 `--local-upstream <主机:端口> --upstream-protocol https` 设置 Worker 实际看到的来源。

匿名 `GET /api/heartbeat` 通过账本的只读 `heartbeat()` 调用获取四项[运维状态](../../outputs/云端运维补强实施与验收.md)，不传递 Cookie 或查询参数。

`GET /api/summary` 通过 HTTPS 和主机检查后只把 `Authorization` 和平台提供的 `CF-Connecting-IP` 交给账本的 `summary()`。入口不保存摘要凭证，不转发 Cookie、查询串或请求体。非 GET 返回 405 和 `Allow: GET`，缺少平台 IP 返回 503。成功响应只包含[接口契约](../../outputs/只读资产摘要接口.md#接口契约)指定的 12 个字段，所有响应禁止缓存。部署前核对当前环境的 `PUBLIC_ORIGIN` 和 `LEDGER` 绑定，先更新 TypeScript 账本再更新入口。

其他 `/api`、`/_maintenance` 请求通过 `LEDGER.getByName("account").fetch(request)` 转发到私有脚本的 `Ledger` 类。转发方法、路径、查询、请求体和业务需要的头。DO 使用入口传入的 `CF-Connecting-IP` 作为登录限流来源，从 `Authorization` 自行验证维护凭据。

账本闹钟每分钟撮合交易，并在北京时间 03:00 后写入当日第一份备份。入口 Cron 每分钟向同一个账本发起计划观察，每五分钟同时检查交易闹钟并在缺失时重新登记。两次计划观察发生重叠时，只执行已经开始的那次。这样即使计划取数缓慢，下一次交易闹钟也能按时进入。维护变更等待在途业务、撮合、观察与备份结束后生效。

所有路径先经过 Worker，统一检查 HTTPS、Host 和写请求的 Origin，再分发静态文件或访问账本。静态请求也计入入口 Worker 请求数。页面导航找不到对应文件时，静态服务回退到首页。HTML 和 API 响应禁用缓存。旧页面的脚本或样式已撤下时，内嵌提示支持手动刷新。刷新会重新加载当前版本首页与资源。

在仓库根目录运行 `node --test cloudflare/entry/entry.test.mjs` 可验证入口转发和拒绝路径。

业务请求体按流累计，最多 128 KiB，能容纳 10,000 字符日记（含 JSON 代理对转义）。超过上限返回 413。受保护的写接口缺少会话 Cookie 时直接返回 401，已携带的 Cookie 仍由账本验证。维护导入只把原始流交给账本，由账本先验证独立凭据再限长读取。其他维护操作不转发正文。
