# 第 4 阶段行情录制和同输入回放

本工具用同一份业务账本导出启动两个临时账户。每轮使用同一交易时钟、证券规则、暂停清单、来源 URL、原始响应字节或错误、实际取得时间，运行原有的 `Worker.tick`、交易引擎和解析器。本机使用 SQLite，另一端使用 workerd 的 SQLite Durable Object。运行状态从新实例开始，与业务副本导入后的首次启动一致。

比较范围包括每轮全部委托字段、按追加次序排列的流水及其金额、币种余额、持仓、故障宽限起点及后台状态。金额序列化为精确十进制字符串。旧流水 ID 逐条比较，新流水各自由数据库应用生成 UUID，核对不重复、笔数、顺序和其余业务字段。

## 运行

从仓库根目录为独立演练构建选择一个新目录。命令所用 `pywrangler` 应与本分支的账本构建版本一致。

```bash
python3 probes/cloudflare-replay/prepare.py .omo/replay-worker
(cd .omo/replay-worker && pywrangler dev --ip 127.0.0.1 --port 19467)
```

在另一个终端用后端虚拟环境的 Python 执行。每次指定一个新的输出目录。

```bash
backend/.venv/bin/python probes/cloudflare-replay/run.py synthetic \
  --output .omo/replay-synthetic --url http://127.0.0.1:19467/replay \
  --key-file .omo/replay-worker/.dev.vars

backend/.venv/bin/python probes/cloudflare-replay/run.py record \
  --initial /private/path/ledger.ndjson --count 2 --interval 60 \
  --output .omo/replay-recording --url http://127.0.0.1:19467/replay \
  --key-file .omo/replay-worker/.dev.vars

backend/.venv/bin/python probes/cloudflare-replay/run.py repeat \
  --bundle .omo/replay-recording/input.json --output .omo/replay-repeat \
  --url http://127.0.0.1:19467/replay --key-file .omo/replay-worker/.dev.vars
```

`record` 仅读取已经授权的 NDJSON 账本副本。录制环境应提供与源站一致的 `PAPER_PAUSED_SYMBOLS` 和扩充规则配置 `STOCKMOCK_INSTRUMENTS_FILE`。程序按活动委托、现有及可能新增的持仓请求分时、报价和参考汇率。保留所有原始字节和来源错误，随后固定本轮交易时钟。两端均从录制包读取。若账户当轮没有活动委托，核对结果只证明该轮账本保持一致；合成场景另覆盖成交和超时。

副本、原始响应和详细预期结果写入权限为 0700 的新目录，文件权限为 0600。`input.json` 可用于后续离线重播，`comparison.json` 仅列各轮各类字段是否相同。代码仓库内的输出限于忽略的 `.omo/`。演练结束后按该次授权清理私有目录。

## 管理入口与验收

`prepare.py` 生成独立的临时服务名、DO 命名空间和管理凭据。该配置关闭公网入口、预览和请求日志，未绑定正式或试站账本。两层处理都校验专用 `REPLAY_ADMIN_KEY`，每次使用新的 DO 并在结束时清空。正常账本构建不包含此入口。若在实际 Cloudflare 私有服务上运行，由独立授权的演练调用方通过 service binding 转发请求；密钥由 Worker secret 配置，本机 `.dev.vars` 仅供本地运行。

合成用例在 7 轮中验证一笔 1230.00 元成交和 0.62 元费用，余额为 998769.38 元。另一笔委托持续缺行情，截止后恰好 20 分钟仍等待，下一分钟终止，迟到样本不会改写终态。故意篡改余额应返回 HTTP 409；缺少必需原始数据应返回 422；错误凭据应返回 403。
