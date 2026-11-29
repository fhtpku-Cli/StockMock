# StockMock｜项目协作说明

## 1. 项目定位与当前状态

- **项目定位**：个人模拟股票持仓练习应用（Mac 常驻服务 + iPhone 局域网访问），正文、报告与交接默认中文。
- **唯一开发根目录**：`/Users/fuhaotian/Projects/StockMock`（2026-11-29 起已脱离 iCloud；正式服务与个人账户位于主目录，新开发在隔离分支/worktree 进行，旧 `Documents` 快照不再使用）。
- **当前上线基线**：Mac 服务已部署 `0.5.0`、风险预览与计划同步、09/12、04 及港美股 2027 日历。`codex/cn-2027-calendar` 待上交所正式通知核对后再合并。Cloudflare 已完成[第 0 阶段免费版验证](outputs/Cloudflare第0阶段免费版验证.md)，原生 JS 入口沿用，完整 Python 账本超过 100 MB 后改用私有 TypeScript 账本。相同 3.04 MB 合成账户在盘中候选 `40acece` 上最高观测 28.47 MB。本人已授权在隔离分支推进至正式切换，进度见[迁移任务书](CURRENT_TASK.md)。历史版本见[协作日志归档](outputs/历史协作日志归档-AGENTS-20261129.md)。

## 2. 常用校验命令

```bash
# 后端与脚本校验（在 backend/ 目录下）
uv run --frozen python -m pytest && uv run --frozen basedpyright
uv run --frozen ruff check app tests typings && uv run --frozen ruff format --check app tests typings
uv run --frozen python ../scripts/test_service.py && uv run --frozen python -m pytest ../scripts/test_backup*.py
uv run --frozen basedpyright ../scripts/backup*.py ../scripts/service.py ../scripts/run-service.py && uv run --frozen ruff check ../scripts/*.py --select E,F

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
- **必须本人确认**：向 `main` 合并或推送新功能、替换或重启运行中的正式服务（`scripts/run-service.py`）、正式账户备份或数据变更、外部付费/开通账号/公开部署、启动已暂缓范围（港股交易、朋友、多账户、自动交易、Cloudflare 云端迁移开发）。

## 5. 核心文档入口

- 项目概览与功能说明：[README.md](README.md)
- 当前待办与排期：[开发进展与路线图](outputs/开发进展与路线图-2026-11-13.md)
- 文档总览与上线记录：[文档总览与维护记录](outputs/文档总览与维护记录.md)
- 原 `AGENTS.md` 历史全文：[历史协作日志归档](outputs/历史协作日志归档-AGENTS-20261129.md)
