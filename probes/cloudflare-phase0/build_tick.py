"""生成一次性测量包，直接选取仓库中的撮合、估值、快照与后台代码。"""

import ast
from pathlib import Path

HERE = Path(__file__).resolve().parent
APP = HERE.parents[1] / "backend/app"
OUT = HERE / "src/probe_core.py"
lines = [
    "from __future__ import annotations",
    "from types import SimpleNamespace, MappingProxyType",
    "from pyodide.ffi import JsException",
    "sqlite3 = SimpleNamespace(OperationalError=JsException)",
    "CATALOG = ()",
]
modules = {
    "models": None,
    "personal_models": None,
    "marketdata_models": None,
    "accounting": None,
    "matching": None,
    "valuation": None,
    "snapshots": {"capture"},
    "catalog": {"instrument"},
    "storage": {"read_rows"},
    "worker": {
        "_utc",
        "_iso",
        "record_success",
        "Worker",
        "GAP_THRESHOLD",
        "GAP_RETENTION",
    },
    "engine": {"Engine"},
}
methods = {"Engine": {"process"}, "Worker": {"__init__", "tick", "_record_success"}}

for module, wanted in modules.items():
    tree = ast.parse((APP / f"{module}.py").read_text())
    for node in tree.body:
        if isinstance(node, ast.ImportFrom):
            if node.module and not node.module.startswith(("app.", "__future__")):
                lines.append(ast.unparse(node))
        elif isinstance(node, ast.Import):
            if all(alias.name != "sqlite3" for alias in node.names):
                lines.append(ast.unparse(node))
        elif isinstance(
            node, (ast.ClassDef, ast.FunctionDef, ast.Assign, ast.AnnAssign)
        ):
            name = (
                node.targets[0].id
                if isinstance(node, ast.Assign)
                else node.target.id
                if isinstance(node, ast.AnnAssign)
                else node.name
            )
            if wanted is not None and name not in wanted:
                continue
            if isinstance(node, ast.ClassDef) and name in methods:
                node.body = [
                    n
                    for n in node.body
                    if isinstance(n, ast.FunctionDef) and n.name in methods[name]
                ]
            lines.append(ast.unparse(node))

OUT.write_text("\n\n".join(lines) + "\n")
