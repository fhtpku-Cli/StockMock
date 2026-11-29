"""只把原测试的文件库准备和旧事务上下文映射到实际 DO 同步回调。"""

import ast
import copy


def is_store_call(node):
    return isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "Store" and node.args


def method(node, names):
    return isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr in names


class Adapt(ast.NodeTransformer):
    def __init__(self):
        self.changes = set()

    def visit_ImportFrom(self, node):
        if node.module == "sqlite3" and all(
            a.name in {"Connection", "OperationalError", "IntegrityError"} for a in node.names
        ):
            node.module = "app.sql"
            self.changes.add("映射数据库错误类型")
        return node

    def visit_Call(self, node):
        if (
            method(node, {"setenv"})
            and len(node.args) == 2
            and ast.unparse(node.args[0]) == "'PAPER_DB'"
            and ast.unparse(node.args[1]) == "str(engine.store.path)"
        ):
            self.changes.add("临时账本路径映射")
            node.args[1] = ast.parse("str(__import__('suite_support').active_path)", mode="eval").body
        if isinstance(node.func, ast.Name) and node.func.id in {"dump", "preserve", "retry_in_new_process"}:
            for i, arg in enumerate(node.args):
                if isinstance(arg, ast.Attribute) and arg.attr == "path":
                    self.changes.add("比较真实业务表和行序")
                    node.args[i] = arg.value
        if method(node, {"iterdump"}):
            self.changes.add("比较真实业务表和行序")
            return ast.Call(ast.Name("dump_connection", ast.Load()), [node.func.value], [])
        if is_store_call(node):
            arg = node.args[0]
            if isinstance(arg, ast.Attribute) and arg.attr == "path":
                self.changes.add("重开同一账本")
                node.args[0] = arg.value
            elif isinstance(arg, ast.BinOp) or isinstance(arg, ast.Name) and arg.id in {"path", "db_path"}:
                self.changes.add("临时库映射")
                node.func = ast.Name("open_test_store", ast.Load())
        return self.generic_visit(node)

    def visit_With(self, node):
        self.generic_visit(node)
        if len(node.items) != 1 or not method(node.items[0].context_expr, {"transaction", "read_transaction"}):
            return node
        item = node.items[0]
        if not isinstance(item.optional_vars, ast.Name):
            raise ValueError("独占文件事务或锁等待")
        self.changes.add("事务上下文")
        body = ast.Module(node.body, [])
        if any(isinstance(n, (ast.Yield, ast.YieldFrom, ast.Break, ast.Continue)) for n in ast.walk(body)):
            raise ValueError("事务内跨越控制流")
        returns = [n for n in ast.walk(body) if isinstance(n, ast.Return)]
        terminal = bool(returns) and isinstance(node.body[-1], ast.Return)
        if returns and not terminal:
            raise ValueError("有条件地从外层函数返回")
        if any(isinstance(n, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)) for n in node.body):
            raise ValueError("事务内有嵌套定义")
        callback = f"_fixture_transaction_{node.lineno}"
        names = sorted(
            {n.id for n in ast.walk(body) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store)}
            - {item.optional_vars.id}
        )
        # 类型声明建立闭包槽位，回调内赋值仍属于原测试的函数作用域。
        prefix = [ast.parse(f"{v}: object").body[0] for v in names]
        fun = ast.parse(f"def {callback}({item.optional_vars.id}):\n    pass").body[0]
        fun.body = ([ast.Nonlocal(names)] if names else []) + node.body
        call = ast.Call(
            ast.Attribute(
                item.context_expr.func.value,
                "atomic" if item.context_expr.func.attr == "transaction" else "snapshot",
                ast.Load(),
            ),
            [ast.Name(callback, ast.Load())],
            [],
        )
        return [*prefix, fun, ast.Return(call) if terminal else ast.Expr(call)]


def adapted(node):
    transform = Adapt()
    result = transform.visit(copy.deepcopy(node))
    return ast.fix_missing_locations(result), transform.changes


# 原断言中两次建库之间的分界；两段在不同 DO 中各自跑完。
SEPARATE_ACCOUNTS = {
    "test_persisted_rule_pause_blocks_enable_preview_and_fill",
    "test_portfolio_quote_changed_when_time_or_price_differs",
}


def separate_accounts(node):
    branches = [copy.deepcopy(node) for _ in range(2)]
    cut = next(
        i
        for i, stmt in enumerate(node.body)
        if isinstance(stmt, ast.Assign) and isinstance(stmt.targets[0], ast.Name) and stmt.targets[0].id == "other"
    )
    branches[0].body = node.body[:cut]
    branches[1].name += "_other_account"
    # 次账户断言使用原测试中的规则定义，不复制开单或启用。
    inputs = [
        s
        for s in node.body[:cut]
        if isinstance(s, ast.Assign) and isinstance(s.targets[0], ast.Name) and s.targets[0].id == "rule"
    ]
    branches[1].body = [*inputs, *node.body[cut:]]
    return branches
