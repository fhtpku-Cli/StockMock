# 在本机 workerd 验证账本

本探针把后端 pytest 收集到的参数化用例带入本机 Python Worker。交易、行情输入及凭据均为测试夹具。每条用例执行前会删除测试对象内的表，因此只可在全新的本地目录启动，且只绑定回环地址。请勿将测试包部署到云端或连接现有账本。

在仓库根目录运行以下命令。需要先安装 backend 的锁定依赖，并让 pywrangler 所需的 uv 版本可用。

```sh
uv sync --frozen --directory backend
result=$(mktemp -d)
backend/.venv/bin/python probes/durable-suite/prepare.py "$result/bundle"
(cd "$result/bundle" && uvx --from workers-py==1.17.9 pywrangler dev --ip 127.0.0.1 --port 18995) &
worker_pid=$!
```

待终端显示 Ready 后，在同一终端运行以下命令。每个请求依次执行最多 12 条，逐项结果写入 results.ndjson，原参数化标识、未选原因及夹具改写归于 inventory.json。

```sh
python3 probes/durable-suite/run.py "$result" --port 18995
kill -INT "$worker_pid"
```

每条测试复用原业务断言及依赖的测试函数。装配阶段将临时文件库、旧事务上下文、数据库异常与 HTTP 测试客户端映射为真实 DurableStore 接口及云端路由。文件库导出比较使用实际业务表与原行序。每次写入都经过 workerd 的 transactionSync。回调计数排除通用建库，包含原测试自身的初始化。没有读写回调的测试只提供同一运行时下的行为证据。

云端 SDK 解码原例通过名为 `stockmock-local-suite-decoder` 的本机私有服务运行。启动套件前，从 `cloudflare/marketdata` 启动该服务。

```sh
(cd cloudflare/marketdata && npx wrangler dev --local --name stockmock-local-suite-decoder --ip 127.0.0.1 --port 18996)
```

最新一次收集 1836 条，其中直接在本机 workerd 执行 1811 条，510 条触发实际账本回调。原后台生命周期用例进入交易闹钟及独立计划轮询。涉及线程的业务并发用例使用 workerd 异步任务、可等待的事件及屏障复现挂起和交错。其余 25 条的理由写入当次 inventory.json。

### 并发、维护和进程重开

用单独目录构建仅供本机的并发夹具。客户端以真实 HTTP 请求进入同一个 Durable Object，测试注入可暂停和释放的行情输入。三组断言分别核对等待行情时重开、慢计划期间的撮合和计划去重、维护等待在途委托及新单拒绝。

```sh
race=$(mktemp -d)
backend/.venv/bin/python probes/durable-suite/prepare.py "$race/bundle" --contention
(cd "$race/bundle" && uvx --from workers-py==1.17.9 pywrangler dev --ip 127.0.0.1 --port 19472)
```

待服务就绪，在另一终端中运行以下命令。合成账本校验记录放在临时目录。

```sh
python3 probes/durable-suite/contention_check.py "$race/race.json" --port 19472
python3 probes/durable-suite/admission_check.py "$race/admission.json" --port 19472
python3 probes/durable-suite/restart_check.py seed "$race/archives.json" --port 19472
```

输入延迟与掉线也由同一个测试对象验证。执行 `python3 probes/durable-suite/recovery_check.py "$race/recovery.json" --port 19472` 可核对提交后意外失败的健康显示、独立恢复与本机 R2 备份。

停止并以同一个目录和端口重启上面的本机 workerd，再执行下行。重启前后对象实例标识必须不同。夹具检验旧格式和当前格式的成交、撤销、终止各一组，完整比较归档、回执、重复请求和冲突请求。

```sh
python3 probes/durable-suite/restart_check.py verify "$race/archives.json" --port 19472
```


### 对照交易所与 HTTP 来源

```sh
PYTHONPATH=backend backend/.venv/bin/python probes/durable-suite/calendar_check.py "$result/calendar.json" --port 18995
curl --fail http://127.0.0.1:18995/storage-boundaries
```

第一个命令逐项核对本机锁定交易所库与工作线程实际返回的逐日边界和分钟开闭状态，另将模拟延长的港美日期表交给工作线程检查。第二个命令验证账本快照内的两次读取、写入提交顺序和午夜前提交但午夜后获得事务的复盘冲突。

构建并发夹具时还会在同一临时目录生成测试入口及合成行情服务。分别从生成的 `reference`、`entry` 目录启动 Wrangler，再调用校验。入口仅允许测试 HTTPS 地址，测试端使用同机自签证书；所有来源及账本均位于回环地址。

```sh
(cd "$race/reference" && npx wrangler dev --local --ip 127.0.0.1 --port 19462)
(cd "$race/entry" && npx wrangler dev --local --ip 127.0.0.1 --port 19463 --local-protocol https)
python3 probes/durable-suite/http_check.py "$race/http.json"
```
