"""无本机 SQLite 扩展时的云端错误映射。"""


class DatabaseError(Exception):
    """云端 SQLite 返回的数据库错误。"""


class IntegrityError(DatabaseError):
    """数据库约束拒绝写入。"""


class OperationalError(DatabaseError):
    """语句执行或存储出错。"""
