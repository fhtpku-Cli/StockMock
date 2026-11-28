import hashlib
import hmac
import json
from typing import Literal

from fastapi import Request
from gateway import app
from pydantic import BaseModel, ConfigDict
from workers import Response, WorkerEntrypoint, asgi


class SyntheticOrder(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    symbol: Literal["TEST199"]
    quantity: Literal[100]


def ledger(request: Request):
    return request.scope["env"].LEDGER.getByName("synthetic")


@app.get("/account")
async def account(request: Request):
    return json.loads(await ledger(request).account_summary())


@app.post("/prepare")
async def prepare(request: Request):
    return json.loads(await ledger(request).prepare_tick())


@app.post("/trade")
async def trade(order: SyntheticOrder, request: Request):
    return json.loads(await ledger(request).measure_tick())


class Default(WorkerEntrypoint):
    async def fetch(self, request):
        authorization = request.headers.get("Authorization") or ""
        digest = hashlib.sha256(authorization.encode()).hexdigest()
        if not hmac.compare_digest(digest, self.env.PROBE_DIGEST):
            return Response("Forbidden", status=403)
        return await asgi.fetch(app, request, self.env, self.ctx)
