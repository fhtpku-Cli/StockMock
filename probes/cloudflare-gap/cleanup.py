import json
import re
import time
import urllib.error
import urllib.request
from setup import root, inventory, Account

account = Account()
get = account.api

names = [json.loads((root / k / "wrangler.jsonc").read_text())["name"] for k in ("gateway", "ledger")]
prefix = names[0].rsplit("-", 1)[0]
old = json.loads((root / "before.json").read_text())
assert re.fullmatch("stockmock-tsgap-[0-9a-f]{10}", prefix)
assert names == [prefix + "-entry", prefix + "-ledger"] and not set(names) & set(old["workers"])
allowed = set(names)
base = "https://api.cloudflare.com/client/v4/accounts/" + account.id


def api(path, method, body=None):
    req = urllib.request.Request(
        base + path,
        method=method,
        headers={"Authorization": "Bearer " + account.token, "Content-Type": "application/json"},
        data=body,
    )
    with urllib.request.urlopen(req, timeout=20) as r:
        data = json.load(r)
        assert data["success"]
        return data["result"]


def owned():
    ws = get("/workers/scripts")
    ss = get("/workers/durable_objects/namespaces")
    assert isinstance(ws, list) and isinstance(ss, list)
    workers = {w["id"] for w in ws if w["id"] in allowed}
    spaces = {s["id"] for s in ss if s["script"] == names[1] and s["class"] == "Ledger" and s["use_sqlite"]}
    assert not spaces.intersection(old["spaces"])
    return workers, spaces


workers, spaces = owned()
obs = {"initial_own_workers": len(workers), "initial_own_spaces": len(spaces)}
ledger, entry = names[1], names[0]
if entry in workers:
    try:
        domain = get("/workers/subdomain")["subdomain"]
        req = urllib.request.Request(
            f"https://{entry}.{domain}.workers.dev/hold",
            method="POST",
            headers={
                "Authorization": "Bearer " + (root / ".key").read_text(),
                "User-Agent": "StockMock-fixed-synthetic-probe",
            },
        )
        with urllib.request.urlopen(req, timeout=12) as r:
            obs["maintenance_status"] = r.status
    except Exception as e:
        obs["maintenance_attempt"] = type(e).__name__
    try:
        api(f"/workers/scripts/{entry}/schedules", "PUT", b"[]")
        c = get(f"/workers/scripts/{entry}/schedules")
        if isinstance(c, dict):
            c = c.get("schedules", c)
        obs["cron_empty_before_delete"] = c == []
    except Exception as e:
        obs["cron_attempt"] = type(e).__name__
# 即使先行停写因网络错误未确认，仍先删除唯一入口，再删除唯一账本，回读应均不存在。
for n in names:
    if n in workers:
        try:
            api(f"/workers/scripts/{n}", "DELETE")
        except urllib.error.HTTPError as e:
            if e.code != 404:
                raise
for _ in range(20):
    w, s = owned()
    if not w and not s:
        break
    time.sleep(3)
else:
    raise RuntimeError("本轮隔离资源仍存在")
obs.update(own_workers_absent=True, own_namespaces_absent=True)
after = inventory(get)
(root / "after.json").write_text(json.dumps(after))
(root / "cleanup-result.json").write_text(json.dumps(obs, indent=2))
print(json.dumps(obs, ensure_ascii=False))
