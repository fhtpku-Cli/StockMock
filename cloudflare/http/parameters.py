"""从共用声明提取 path、query、header 和 body 的 Pydantic 验证规则。"""

from __future__ import annotations

import inspect
from dataclasses import dataclass
from functools import cached_property
from typing import TYPE_CHECKING, Annotated, Literal, cast, final, get_args, get_origin, get_type_hints

from pydantic import BaseModel, TypeAdapter, ValidationError
from pydantic.fields import FieldInfo

from app.http_bindings import Request as BoundRequest
from app.http_bindings import Response as BoundResponse
from app.http_lite import Header

if TYPE_CHECKING:
    from app.http_lite import Endpoint, Request, Response

type Source = Literal["path", "query", "model_query", "header", "body", "request", "response"]
MISSING = inspect.Parameter.empty


@dataclass
class Parameter:
    """声明中的类型、来源与默认值。"""

    name: str
    annotation: object
    source: Source
    alias: str
    default: object

    @cached_property
    def validator(self) -> TypeAdapter[object]:
        """在首次使用时构造 Pydantic 验证器。"""
        return TypeAdapter(cast("type[object]", self.annotation))


def parameters(endpoint: Endpoint, path_names: set[str]) -> list[Parameter]:
    """保留声明中的约束、模型、请求头名称和路径参数。"""
    types = cast("dict[str, object]", get_type_hints(endpoint, include_extras=True))
    result: list[Parameter] = []
    for name, param in inspect.signature(endpoint).parameters.items():
        annotation = types[name]
        base, *markers = (
            cast("tuple[object, ...]", get_args(annotation)) if get_origin(annotation) is Annotated else (annotation,)
        )
        header = next(
            (
                m
                for m in markers
                if isinstance(m, Header) or (isinstance(m, FieldInfo) and type(m).__name__ == "Header")
            ),
            None,
        )
        alias = (header.alias or name) if header is not None else name
        source: Source
        if name in path_names:
            source = "path"
        elif base is BoundRequest:
            source = "request"
        elif base is BoundResponse:
            source = "response"
        elif header is not None:
            source = "header"
            annotation = base
        elif isinstance(base, type) and issubclass(base, BaseModel):
            source = "model_query" if markers else "body"
            annotation = base
        else:
            source = "query"
        result.append(Parameter(name, annotation, source, alias, cast("object", param.default)))
    order = {"path": 0, "query": 1, "model_query": 1, "header": 2, "body": 3, "request": 4, "response": 4}
    return sorted(result, key=lambda p: order[p.source])


@final
class InputValidationError(Exception):
    """保留原 API 的逐项错误位置。"""

    def __init__(self, errors: list[dict[str, object]]) -> None:
        """错误供 HTTP 422 响应序列化。"""
        super().__init__()
        self.errors = errors


@dataclass
class Inputs:
    """一次请求中已解码的各类输入。"""

    path: dict[str, str]
    query: dict[str, list[str]]
    headers: dict[str, str]
    body: object
    request: Request
    response: Response

    def extract(self, p: Parameter, other_query: set[str]) -> tuple[tuple[str, ...], object]:
        """提取原始值；独立查询参数从查询模型的额外字段中排除。"""
        loc = (p.source, p.alias)
        match p.source:
            case "path":
                return loc, self.path[p.alias]
            case "header":
                return loc, self.headers.get(p.alias.lower(), MISSING)
            case "model_query":
                own = cast("type[BaseModel]", p.annotation).model_fields
                raw = {
                    k: vs[-1] if len(vs) == 1 or k in own else vs
                    for k, vs in self.query.items()
                    if k not in other_query or k in own
                }
                return ("query",), raw
            case "query":
                return loc, self.query[p.alias][-1] if p.alias in self.query else MISSING
            case "body":
                return ("body",), self.body
            case _:
                raise ValueError("参数未声明输入来源")

    def arguments(self, params: list[Parameter]) -> dict[str, object]:
        """聚合所有字段错误后才返回，并在校验通过后调用处理函数。"""
        query_names = {p.alias for p in params if p.source == "query"}
        values: dict[str, object] = {}
        errors: list[dict[str, object]] = []
        for p in params:
            if p.source in {"request", "response"}:
                values[p.name] = self.request if p.source == "request" else self.response
                continue
            loc, raw = self.extract(p, query_names)
            if raw is MISSING:
                if p.default is MISSING:
                    errors.append({"type": "missing", "loc": loc, "msg": "Field required", "input": None})
                else:
                    values[p.name] = p.default
                continue
            try:
                values[p.name] = p.validator.validate_python(raw, from_attributes=True)
            except ValidationError as exc:
                errors.extend({**e, "loc": (*loc, *e["loc"])} for e in exc.errors(include_url=False))
        if errors:
            raise InputValidationError(errors)
        return values
