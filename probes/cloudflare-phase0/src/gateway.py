import hashlib
import hmac
import json
import logging
import time
from datetime import UTC, datetime
from urllib.parse import urlsplit
from uuid import uuid4
from zoneinfo import ZoneInfo

import public_sources
from fastapi import FastAPI
from pydantic import BaseModel
from workers import Request, Response, WorkerEntrypoint, asgi, fetch

app = FastAPI()


class CatalogSummary(BaseModel):
    candidates: int


@app.post("/framework")
async def framework() -> CatalogSummary:
    return CatalogSummary(candidates=200)


class Default(WorkerEntrypoint):
    async def fetch(self, request):
        header = request.headers.get("Authorization") or ""
        if not hmac.compare_digest(
            hashlib.sha256(header.encode()).hexdigest(), self.env.PROBE_DIGEST
        ):
            return Response("Forbidden", status=403)
        path = urlsplit(request.url).path
        if request.method != "POST":
            return Response("Not found", status=404)
        if path.startswith("/decode/"):
            symbol = path.split("/")[-1]
            return await self.env.DECODER.fetch(
                Request("https://probe.invalid/" + symbol)
            )
        if path == "/sources":
            return Response(await public_sources.inspect())
        if path == "/framework":
            return await asgi.fetch(app, request, self.env, self.ctx)
        obj = self.env.LEDGER.getByName("synthetic")
        if path == "/transactions":
            return Response(await obj.inspect_transactions())
        if path == "/prepare":
            return Response(await obj.prepare_tick())
        if path == "/tick":
            return Response(await obj.measure_tick())
        if path == "/arm":
            return Response(await obj.arm())
        if path == "/events":
            return Response(await obj.events())
        if path == "/runtime":
            start = time.monotonic()
            fx = await fetch(
                "https://api.frankfurter.dev/v2/rates?base=CNY&quotes=USD,HKD"
            )
            rows = json.loads(await fx.text())
            zones = {}
            for zone in ("America/New_York", "Asia/Shanghai", "Asia/Hong_Kong"):
                try:
                    zones[zone] = [
                        datetime(2027, month, 15, tzinfo=ZoneInfo(zone))
                        .utcoffset()
                        .total_seconds()
                        for month in (1, 7)
                    ]
                except KeyError:
                    zones[zone] = "missing"
            logging.getLogger("phase0").info("synthetic runtime probe")
            return Response(
                json.dumps(
                    {
                        "zones": zones,
                        "ttl_elapsed": time.monotonic() - start,
                        "utc_year": datetime.now(UTC).year,
                        "uuid_version": uuid4().version,
                        "fx_status": fx.status,
                        "fx_rows": len(rows),
                    }
                )
            )
        return Response("Not found", status=404)
