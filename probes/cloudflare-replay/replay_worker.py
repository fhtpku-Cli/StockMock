"""仅存在于独立演练包的管理入口；每个请求使用全新的临时 DO。"""

import hmac
import json
import logging
from urllib.parse import urlsplit

from durable_store import DurableStore
from ledger_transfer import restore_ledger
from replay_core import Replay
from workers import DurableObject, Response, WorkerEntrypoint

from app.storage import Store


def authorized(env, request):
    key = getattr(env, "REPLAY_ADMIN_KEY", "")
    supplied = request.headers.get("Authorization") or ""
    return bool(key) and hmac.compare_digest(
        supplied.encode(), ("Bearer " + key).encode()
    )


logging.getLogger("app.worker").disabled = True
logging.getLogger("app.engine").disabled = True


class Default(WorkerEntrypoint):
    async def fetch(self, request):
        if not authorized(self.env, request):
            return Response("无权执行演练", status=403)
        if request.method != "POST" or urlsplit(request.url).path != "/replay":
            return Response("未找到", status=404)
        stub = self.env.REPLAY.get(self.env.REPLAY.newUniqueId())
        return await stub.fetch(request)


class Rehearsal(DurableObject):
    async def fetch(self, request):
        if not authorized(self.env, request):
            return Response("无权执行演练", status=403)
        try:
            data = json.loads(await request.text())
            store = Store(DurableStore(self.ctx.storage))
            restore_ledger(store, data["initial"])
            replay = Replay(store, data["configuration"])
            frames, expected = data["frames"], data["expected"]
            if not frames or len(frames) != len(expected):
                raise ValueError("回放轮次不匹配")
            checks = []
            for frame, local in zip(frames, expected, strict=True):
                actual = replay.tick(frame)
                checks.append(
                    {key: local.get(key) == value for key, value in actual.items()}
                )
            matched = all(all(row.values()) for row in checks)
            return Response.from_json(
                {"match": matched, "checks": checks}, status=200 if matched else 409
            )
        except Exception:
            # 管理响应不携带凭据、证券、账本内容或原始行情。
            return Response("演练输入或执行失败", status=422)
        finally:
            await self.ctx.storage.deleteAll()
