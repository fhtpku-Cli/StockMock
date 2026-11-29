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

本轮收集 1835 条，实际执行 1745 条，1739 条通过。其中 466 条经过账本回调。6 条未通过，涉及同一用例的两个独立账本、本机默认应用工厂以及注入清理故障的 SQLite 触发器。剩余 90 条保留为未执行，涉及线程或子进程、本机依赖、真实网关或全年日历对照。多证券成交中断重放与事务中途抛错回滚的原断言均可在此探针复验。部署资源与内存须另行实测。
