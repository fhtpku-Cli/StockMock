# StockMock｜项目协作说明

## 1. 项目定位与当前状态

- **项目定位**：个人模拟股票持仓练习应用，电脑和手机访问同一云端账户。正文、报告与交接默认中文。
- **开发根目录**：`/Users/fuhaotian/Projects/StockMock`。开发在隔离分支或工作区进行。主目录保留切换前的本机账本、密码与回退材料，禁止直接启动旧服务。
- **当前正式环境**：自 2026 年 12 月 12 日 13:07 起，Cloudflare 为唯一写入方。网页入口连接私有 TypeScript 账本和行情服务，SQLite Durable Object 保存账户，R2 每日备份。12 月 14 日首个交易日复查通过。保留 0.5.0、风险预览与计划同步、09/12、04 和三地 2027 日历。[A 股年度日历](outputs/2027交易日历核对与更新计划.md#2026-12-23-正式发布与复验)已于 12 月 23 日更新到私有账本。见[迁移记录](CURRENT_TASK.md)、[云端说明](cloudflare/README.md)、[切换与回退](cloudflare/正式切换与回退手册.md)及[协作日志归档](outputs/历史协作日志归档-AGENTS-20261129.md)。

## 2. 常用校验命令

```bash
# 后端与脚本校验（在 backend/ 目录下）
uv run --frozen python -m pytest && uv run --frozen basedpyright
uv run --frozen ruff check app tests typings && uv run --frozen ruff format --check app tests typings
uv run --frozen python ../scripts/test_service.py && uv run --frozen python -m pytest ../scripts/test_backup*.py
uv run --frozen basedpyright ../scripts/backup*.py ../scripts/service.py ../scripts/run-service.py && uv run --frozen ruff check ../scripts/*.py --select E,F

# 在隔离工作区验证云端入口、迁移和真实 SQLite 回滚
(cd backend && PYTHONPATH="$PWD:$PWD/..:$PWD/../scripts" uv run --frozen python -m pytest ../cloudflare/http ../cloudflare/test_ledger_transfer.py ../scripts/test_cloud_validation.py)
node --test cloudflare/entry/entry.test.mjs
(cd cloudflare/ledger-ts && npm run check && npm test && npm run test:durable)
# 前端校验（在 frontend/ 目录下）
bun run test && bun run build
# 浏览器端到端验证：bun run test:browser && bun run test:trading
```

## 3. 核心规则与模块边界

- **交易与数据口径不变**：成交按当时取得的合格完整区间，后续修订不改历史账本；保留 20 分钟新单保护与故障宽限；完整/历史日/归档快照不重算；禁止数据源失败后静默改用假行情。
- **工程与安全基线**：金额使用精确十进制或整型最小单位，用事务和唯一约束防重防负，不滥设工程 gate；页面只呈现帮助用户决策的信息；默认只监听本机，严禁提交或泄露密钥、登录密码、个人数据库或未经许可再分发的行情数据。
- **并发文件所有权**：`trade_engine` 拥有 `backend/`（不含 `marketdata.py` 及对应测试）；`market_data` 拥有 `marketdata*.py`、`backend/tests/test_marketdata.py` 与 `work/data_probe/`；`portfolio_ui` 拥有 `frontend/`；主智能体负责方案、根目录文档与验收，不与成员同写代码、不回滚他人工作。
- **只读不冒充实机**：静态检查与本地只读检查不得冒充真实成交或本人设备验收。

## 4. 授权边界（默认放行 vs 必须确认）

- **默认放行**：方案确认后，在隔离分支/worktree 内自主完成开发、测试、文档与独立审查；跨 Agent 交接统一维护根目录 `CURRENT_TASK.md`。
- **必须本人确认**：向 `main` 合并或推送新功能、调整生产配置、重新部署、切换或恢复旧 Mac 服务、正式账户备份或数据变更、外部付费/开通账号/公开部署、启动已暂缓范围（港股交易、朋友、多账户、自动交易）。

### 主分支更新后的固定收尾流程

每次获准合并或推送到 GitHub `main` 后，由交付人完成以下步骤。即使在独立工作区开发，也要同步第 1 节指定的本机主目录。

1. 在主目录执行 `git fetch origin main`，确认 GitHub 上最终的 `main` 提交已通过全部 CI 检查。
2. 用 `git status -sb` 确认主目录当前分支为 `main`、工作区干净且无本地独有提交，再执行 `git merge --ff-only origin/main`。如有未提交改动、分支分叉或无法快进，保留现场并说明原因，禁止强制覆盖。
3. 用 `git rev-parse HEAD` 和 `git ls-remote origin refs/heads/main` 核对本机与 GitHub 的提交号，再检查工作区状态。若远端又有更新，对最新提交重复上述步骤。交付时报告提交号、CI 结果和主目录同步状态。

## 5. 核心文档入口

- 项目概览与功能说明：[README.md](README.md)
- 当前待办与排期：[开发进展与路线图](outputs/开发进展与路线图-2026-11-13.md)
- 文档总览与上线记录：[文档总览与维护记录](outputs/文档总览与维护记录.md)
- 原 `AGENTS.md` 历史全文：[历史协作日志归档](outputs/历史协作日志归档-AGENTS-20261129.md)
