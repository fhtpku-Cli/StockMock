"""按 pytest 实际收集的参数化条目组装本地 workerd 回归包；业务代码与测试断言保持原样。"""

from __future__ import annotations

import argparse
import ast
import contextlib
import copy
import dataclasses
import datetime
import decimal
import io
import json
import os
import shutil
import symtable
import sys
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path

import pytest
from adapt import SEPARATE_ACCOUNTS, adapted, separate_accounts

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
BACKEND = ROOT / "backend"
ALLOWED_FIXTURES = {"engine", "monkeypatch", "tmp_path", "caplog", "network", "api", "client", "us_year_end"}
HTTP_IMPORTS = {
    ("fastapi.testclient", "TestClient"),
    ("app.main", "create_app"),
    ("app.main", "configured_engine"),
    ("app.main", "configured_parts"),
    ("tests.socket_support", "server"),
    ("tests.socket_support", "client"),
}
NATIVE = {"socket", "subprocess", "httpx", "httpx2", "sqlite3", "exchange_calendars", "pandas", "numpy", "quickjs"}
COOPERATIVE = {("threading", "Event"), ("threading", "Barrier"), ("concurrent.futures", "ThreadPoolExecutor")}
NATIVE_THREAD_CASES = {
    "test_enable_parallel_idempotence",
    "test_slow_plan_client_lock_does_not_block_real_worker",
}
HTTP = {"fastapi", "starlette", "app.main", "app.security"}


class Unsupported(Exception):
    """记录该条原测试所依赖的环境。"""


@dataclass
class Source:
    lines: list[str]
    definitions: dict[str, ast.stmt]


def module(path: Path) -> Source:
    text = path.read_text()
    names = {}
    for node in ast.parse(text).body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            names[node.name] = node
        elif isinstance(node, (ast.ImportFrom, ast.Import)):
            for alias in node.names:
                names[alias.asname or alias.name.split(".")[0]] = node
        elif isinstance(node, (ast.Assign, ast.AnnAssign, ast.TypeAlias)):
            for binding in ast.walk(node):
                if isinstance(binding, ast.Name) and isinstance(binding.ctx, ast.Store):
                    names[binding.id] = node
    return Source(text.splitlines(keepends=True), names)


class Collector:
    def pytest_collection_finish(self, session):
        self.items = list(session.items)


def serialize(value):
    if type(value) in {int, bool, str, float, type(None)}:
        return value
    if isinstance(value, (datetime.datetime, datetime.date)):
        return {"type": type(value).__name__, "value": value.isoformat()}
    if isinstance(value, Exception):
        if hasattr(value, "detail"):
            args = [value.code, value.detail]
        elif hasattr(value, "message"):
            args = [value.code, value.message, value.status]
        else:
            args = list(value.args)
        return {
            "type": "exception",
            "module": type(value).__module__,
            "name": type(value).__name__,
            "value": [serialize(a) for a in args],
        }
    if isinstance(value, bytes):
        return {"type": "bytes", "value": value.hex()}
    if isinstance(value, dict):
        return {"type": "dict", "value": {k: serialize(v) for k, v in value.items()}}
    if dataclasses.is_dataclass(value) and type(value).__module__.startswith(("app.", "tests.")):
        return {
            "type": "dataclass",
            "module": type(value).__module__,
            "name": type(value).__name__,
            "value": {f.name: serialize(getattr(value, f.name)) for f in dataclasses.fields(value)},
        }
    if isinstance(value, decimal.Decimal):
        return {"type": "decimal", "value": str(value)}
    if isinstance(value, datetime.timedelta):
        return {"type": "timedelta", "value": value.total_seconds()}
    if isinstance(value, (tuple, list, set, frozenset)):
        return {"type": type(value).__name__, "value": [serialize(x) for x in value]}
    raise Unsupported("待移植参数：" + type(value).__name__)


class Selection:
    def __init__(self):
        self.adapted = {}
        self.modules = {"tests." + p.stem: module(p) for p in (BACKEND / "tests").glob("*.py")}

    def dependencies(self, mod, name, selected):
        if (mod, name) in selected:
            return
        selected.add((mod, name))
        node = self.modules[mod].definitions[name]
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            alias = next(a for a in node.names if (a.asname or a.name.split(".")[0]) == name)
            imported = node.module if isinstance(node, ast.ImportFrom) else alias.name
            if imported == "app" and alias.name == "main":
                self.adapted[(mod, name)] = {"测试应用改走云路由"}
                return
            if (imported, alias.name) in {
                ("tests.round_support", "retry_in_new_process"),
                ("app.marketdata_daily", "decode_daily"),
            }:
                self.adapted[(mod, name)] = {"独立沙箱或持久库重开"}
                return
            if imported == "tests.market_session_support" and alias.name in {"dump", "preserve"}:
                self.adapted[(mod, name)] = {"比较真实业务表和行序"}
                return
            if imported == "sqlite3" and isinstance(node, ast.Import):
                self.adapted[(mod, name)] = {"映射数据库错误类型"}
                return
            if (imported, alias.name) in HTTP_IMPORTS:
                self.adapted[(mod, name)] = {"测试客户端改走云路由"}
                return
            if imported in HTTP or imported.split(".")[0] in HTTP:
                raise Unsupported("待云端 HTTP 客户端复用：" + imported)
            if imported.split(".")[0] in NATIVE:
                raise Unsupported("本机依赖：" + imported)
            if (imported, alias.name) in COOPERATIVE:
                self.adapted[(mod, name)] = {"原线程并发由 workerd 异步任务及等待原语执行"}
                return
            if imported == "concurrent.futures" or (imported == "threading" and alias.name in {"Thread", "Barrier"}):
                raise Unsupported("本机线程调度")
            if imported.startswith("tests.") and isinstance(node, ast.ImportFrom):
                self.dependencies(imported, alias.name, selected)
            return
        try:
            _, edits = adapted(node)
        except ValueError as error:
            raise Unsupported("文件事务控制流：" + str(error)) from error
        self.adapted[(mod, name)] = edits
        selection_node = node
        if isinstance(node, ast.FunctionDef) and name.startswith("test_"):
            selection_node = copy.deepcopy(node)
            selection_node.decorator_list = [
                d for d in selection_node.decorator_list if "pytest.mark.parametrize" not in ast.unparse(d)
            ]
        # Python 的符号表识别同名局部变量，避免将 fixture 形参误认作模块级工厂。
        try:
            table = symtable.symtable(
                "from __future__ import annotations\n" + ast.unparse(selection_node), "<suite>", "exec"
            )
            tables = [table]
            refs = set()
            for t in tables:
                tables.extend(t.get_children())
                refs.update(x.get_name() for x in t.get_symbols() if x.is_global() and x.is_referenced())
        except SyntaxError:
            refs = set(self.modules[mod].definitions)
        for part in ast.walk(selection_node):
            if (
                isinstance(part, ast.Name)
                and isinstance(part.ctx, ast.Load)
                and (part.id in refs or isinstance(node, ast.ClassDef))
                and part.id in self.modules[mod].definitions
            ):
                self.dependencies(mod, part.id, selected)
            if isinstance(part, (ast.Import, ast.ImportFrom)):
                imports = [part.module] if isinstance(part, ast.ImportFrom) else [a.name for a in part.names]
                if (
                    isinstance(part, ast.ImportFrom)
                    and part.module == "sqlite3"
                    and all(a.name in {"Connection", "OperationalError", "IntegrityError"} for a in part.names)
                ):
                    continue
                if any((p or "").split(".")[0] in NATIVE | HTTP | {"concurrent", "threading"} for p in imports):
                    raise Unsupported("函数内本机依赖：" + ",".join(imports))
            if isinstance(part, ast.Attribute):
                if (
                    isinstance(part.value, ast.Name)
                    and part.value.id == "sqlite3"
                    and part.attr not in {"Error", "Connection", "IntegrityError", "OperationalError"}
                ):
                    raise Unsupported("本机 SQLite 文件 API")
                if part.attr == "to_thread":
                    raise Unsupported("本机线程调度")

    def emit(self, out, all_selected):
        folder = out / "tests"
        folder.mkdir(exist_ok=True)
        (folder / "__init__.py").write_text("")
        by_module = defaultdict(list)
        for mod, name in all_selected:
            by_module[mod].append(name)
        for mod, names in by_module.items():
            source = self.modules[mod]
            parts = [
                "from __future__ import annotations\n",
                "from suite_support import open_test_store, dump_connection\n",
            ]
            seen = set()
            for name in sorted(names, key=lambda n: (source.definitions[n].lineno, n)):
                node = source.definitions[name]
                if isinstance(node, (ast.ImportFrom, ast.Import)):
                    alias = next(a for a in node.names if (a.asname or a.name.split(".")[0]) == name)
                    prefix = "from " + node.module + " import " if isinstance(node, ast.ImportFrom) else "import "
                    if isinstance(node, ast.ImportFrom) and (node.module, alias.name) in HTTP_IMPORTS:
                        prefix = "from suite_http import "
                    if isinstance(node, ast.ImportFrom) and (node.module, alias.name) in COOPERATIVE:
                        parts.append("from suite_cooperative import " + ast.unparse(alias) + "\n")
                    elif isinstance(node, ast.ImportFrom) and (node.module, alias.name) in {
                        ("tests.round_support", "retry_in_new_process"),
                        ("app.marketdata_daily", "decode_daily"),
                    }:
                        parts.append("from suite_support import " + ast.unparse(alias) + "\n")
                    elif isinstance(node, ast.ImportFrom) and node.module == "app" and alias.name == "main":
                        parts.append("import suite_http as main\n")
                    elif (
                        isinstance(node, ast.ImportFrom)
                        and node.module == "tests.market_session_support"
                        and alias.name in {"dump", "preserve"}
                    ):
                        parts.append(f"from suite_support import {alias.name}\n")
                    elif isinstance(node, ast.Import) and alias.name == "sqlite3":
                        parts.append("from suite_support import sql_errors as sqlite3\n")
                    else:
                        parts.append(prefix + ast.unparse(alias) + "\n")
                elif node.lineno not in seen:
                    seen.add(node.lineno)
                    first = min([node.lineno, *(d.lineno for d in getattr(node, "decorator_list", []))])
                    if isinstance(node, ast.FunctionDef) and name.startswith("test_"):
                        node = copy.deepcopy(node)
                        node.decorator_list = [
                            d for d in node.decorator_list if "pytest.mark.parametrize" not in ast.unparse(d)
                        ]
                        first = min([node.lineno, *(d.lineno for d in node.decorator_list)])
                    if name in SEPARATE_ACCOUNTS:
                        for branch in separate_accounts(node):
                            parts.append(ast.unparse(adapted(branch)[0]) + "\n")
                    elif self.adapted.get((mod, name)):
                        parts.append(ast.unparse(adapted(node)[0]) + "\n")
                    else:
                        parts.append("".join(source.lines[first - 1 : node.end_lineno]) + "\n")
            (folder / (mod.split(".")[-1] + ".py")).write_text("\n".join(parts))


def classify(target: Path):
    collector = Collector()
    sys.path.insert(0, str(BACKEND))
    os.chdir(BACKEND)
    with contextlib.redirect_stdout(io.StringIO()):
        rc = pytest.main(["--collect-only", "-q"], plugins=[collector])
    if rc:
        raise RuntimeError(f"pytest collection: {rc}")
    selection = Selection()
    selected = set()
    selection.dependencies("tests.test_engine", "ControlledProvider", selected)
    cases = []
    inventory = []
    for item in collector.items:
        nodeid = item.nodeid
        mod = "tests." + item.path.stem
        params = getattr(getattr(item, "callspec", None), "params", {})
        fixtures = sorted(set(item._fixtureinfo.argnames) - set(params))
        name = item.originalname or item.name
        row = {"id": nodeid, "module": mod, "name": name, "fixtures": fixtures}
        try:
            if name in NATIVE_THREAD_CASES:
                raise Unsupported("本机线程共享缓存/准入/后台，云端用服务绑定或真实并发 HTTP 专测")
            remaining = set(fixtures) - ALLOWED_FIXTURES
            if remaining:
                raise Unsupported("依赖原 fixture：" + ",".join(sorted(remaining)))
            if name == "test_archived_retry_returns_final_order_after_reload" and params == {
                "legacy": True,
                "terminal": "filled",
            }:
                raise Unsupported("实际重启 workerd 后运行 restart_check.py 验证旧格式成交回执")
            if name == "test_configured_parts_returns_same_provider_instance":
                raise Unsupported("本机展示与交易共用实例；云端三用途独立")
            if name in {
                "test_mutation_rejects_cross_origin",
                "test_private_https_cookie_and_origin",
                "test_untrusted_forwarded_proto_does_not_enable_remote_http",
            }:
                raise Unsupported("网关 HTTPS、Host 或 Origin 边界，须实际入口验证")
            if (
                item.path.stem == "test_https_socket"
                or name == "test_http_discovery_persists_observation_without_trade_eligibility"
            ):
                raise Unsupported("须实际网关验证 Origin 或套接字对端身份")
            if name == "test_snapshot_keeps_first_read_when_separate_writer_commits":
                raise Unsupported("本机 WAL：同一调用栈另开连接提交")
            closure = set()
            setups = []
            for fixture in item.fixturenames:
                defs = item._fixtureinfo.name2fixturedefs.get(fixture, ())
                if not defs or fixture in {"engine", "tmp_path", "caplog", "monkeypatch"} or fixture in params:
                    continue
                original = defs[-1]
                src = original.func.__module__
                if src in selection.modules and fixture in selection.modules[src].definitions:
                    selection.dependencies(src, fixture, closure)
                    if set(original.argnames) - set(fixtures) - set(params) - {"engine", "monkeypatch", "tmp_path"}:
                        raise Unsupported("fixture 依赖：" + fixture)
                    setups.append((src, fixture, original.argnames))

            selection.dependencies(mod, name, closure)
            args = {k: serialize(v) for k, v in params.items()}
            for v in params.values():
                if dataclasses.is_dataclass(v) and type(v).__module__.startswith("tests."):
                    selection.dependencies(type(v).__module__, type(v).__name__, closure)
            row.update(
                params=args,
                index=len(cases),
                second_account=name in SEPARATE_ACCOUNTS,
                setups=setups,
                needs_engine="engine" in item.fixturenames,
                edits=sorted(set().union(*(selection.adapted.get(k, set()) for k in closure))),
            )
            cases.append(row.copy())
            selected.update(closure)
            row["selection"] = "已选择"
        except Unsupported as error:
            row["selection"] = str(error)
        inventory.append(row)
    selection.emit(target / "src", selected)
    (target / "src" / "suite_cases.py").write_text("CASES = " + repr(cases) + "\n")
    (target.parent / "inventory.json").write_text(json.dumps(inventory, ensure_ascii=False, indent=2))
    print(f"收集 {len(inventory)}，选择 {len(cases)}，其他 {len(inventory) - len(cases)}")
    print(Counter(row["selection"] for row in inventory))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("target", type=Path)
    parser.add_argument("--contention", action="store_true")
    args = parser.parse_args()
    target = args.target.resolve()
    target.mkdir(parents=True, exist_ok=False)
    src = target / "src"
    src.mkdir(parents=True, exist_ok=True)
    for f in (BACKEND / "app").glob("*.py"):
        (src / "app").mkdir(exist_ok=True)
        shutil.copyfile(f, src / "app" / f.name)
    shutil.copyfile(ROOT / "cloudflare" / "durable_store.py", src / "durable_store.py")
    shutil.copyfile(ROOT / "cloudflare" / "ledger_transfer.py", src / "ledger_transfer.py")
    directory = src / "cloudflare" / "http"
    directory.mkdir(exist_ok=True, parents=True)
    for module_name in ("parameters.py", "router.py"):
        shutil.copyfile(ROOT / "cloudflare" / "http" / module_name, directory / module_name)
    for file in ("ledger_worker.py", "marketdata/bridge.py"):
        shutil.copyfile(ROOT / "cloudflare" / file, src / Path(file).name)
    shutil.copyfile(HERE / "http_fixture.py", src / "suite_http.py")
    shutil.copyfile(HERE / "support.py", src / "suite_support.py")
    shutil.copyfile(HERE / "runner.py", src / "main.py")
    shutil.copyfile(HERE / "storage_cases.py", src / "storage_cases.py")
    shutil.copyfile(HERE / "calendar_probe.py", src / "calendar_probe.py")
    shutil.copyfile(HERE / "cooperative.py", src / "suite_cooperative.py")
    config = {
        "name": "stockmock-local-durable-suite",
        "main": "src/main.py",
        "compatibility_date": "2026-11-01",
        "compatibility_flags": ["python_workers"],
        "workers_dev": False,
        "services": [{"binding": "DECODER", "service": "stockmock-local-suite-decoder"}],
        "preview_urls": False,
        "durable_objects": {"bindings": [{"name": "LEDGER", "class_name": "Ledger"}]},
        "migrations": [{"tag": "v1", "new_sqlite_classes": ["Ledger"]}],
    }
    if args.contention:
        config["name"] = "stockmock-local-contention"
        config["services"] = [{"binding": "REFERENCE", "service": "stockmock-local-reference"}]
        config["r2_buckets"] = [{"binding": "BACKUPS", "bucket_name": "stockmock-local-contention-backups"}]
        config["vars"] = {
            "MARKETDATA": "offline",
            "PAPER_PASSWORD": "local-synthetic-password-3817",
            "STOCKMOCK_MAINTENANCE_KEY": "local-synthetic-maintenance",
            "DAILY_BACKUP": "on",
        }
    (target / "wrangler.jsonc").write_text(json.dumps(config))
    deps = (ROOT / "cloudflare" / "pyproject.toml").read_text()
    packages = ['"pytest==9.1.1"']
    if '"anyio' not in deps:
        packages.append('"anyio==4.16.0"')
    deps = deps.replace("dependencies = [", "dependencies = [" + ", ".join(packages) + ",", 1)
    (target / "pyproject.toml").write_text(deps)
    if args.contention:
        selection = Selection()
        selected = set()
        for name in ("ControlledProvider", "NOW", "request", "sample"):
            selection.dependencies("tests.test_engine", name, selected)
        selection.emit(src, selected)
        shutil.copyfile(HERE / "contention.py", src / "main.py")
        shutil.copyfile(HERE / "http_cases.py", src / "http_cases.py")
        for folder, main in (("reference", HERE / "reference.mjs"), ("entry", ROOT / "cloudflare/entry/index.mjs")):
            local = target.parent / folder
            local.mkdir()
            shutil.copyfile(main, local / main.name)
            settings = {
                "name": "stockmock-local-" + folder,
                "main": main.name,
                "compatibility_date": "2026-11-01",
                "workers_dev": False,
                "preview_urls": False,
            }
            if folder == "entry":
                settings["vars"] = {"PUBLIC_ORIGIN": "https://localhost:19463"}
                settings["durable_objects"] = {
                    "bindings": [{"name": "LEDGER", "class_name": "Ledger", "script_name": config["name"]}]
                }
            (local / "wrangler.jsonc").write_text(json.dumps(settings))
    else:
        classify(target)


if __name__ == "__main__":
    main()
