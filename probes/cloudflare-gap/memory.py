from datetime import datetime, UTC, timedelta
import json
import re
import sys
from urllib.request import Request, urlopen
from setup import root, Account

account = Account()
get = account.api


def query(value):
    req = Request(
        "https://api.cloudflare.com/client/v4/graphql",
        data=json.dumps({"query": value}).encode(),
        headers={"Authorization": "Bearer " + account.token, "Content-Type": "application/json"},
    )
    with urlopen(req, timeout=30) as response:
        return json.load(response)


def write(p, v):
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(v, indent=2, ensure_ascii=False))
    tmp.replace(p)


def dt(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00")).astimezone(UTC)


def minute(t):
    return t.replace(second=0, microsecond=0)


site = out = root
ident = out / "cf-memory-identity.json"
detail = out / "cf-memory-actions.jsonl"
summary = out / "cf-memory-window.json"
if sys.argv[1] == "identity":
    name = json.loads((site / "ledger/wrangler.jsonc").read_text())["name"]
    assert re.fullmatch(r"stockmock-(?:tsgap|live-ts)-[0-9a-f]{10}-ledger", name)
    (ns,) = [
        s["id"]
        for s in get("/workers/durable_objects/namespaces")
        if s["script"] == name and s["class"] == "Ledger"
    ]
    dep = max(get("/workers/scripts/" + name + "/deployments")["deployments"], key=lambda d: d["created_on"])
    (version,) = dep["versions"]
    assert version["percentage"] == 100
    write(
        ident,
        dict(
            namespace=ns,
            version=version["version_id"],
            script=name,
            source=(site / "revision").read_text().strip(),
            at=datetime.now(UTC).isoformat(),
        ),
    )
    print("已保存命名空间与100%部署版本", version["version_id"])
    sys.exit()
i = json.loads(ident.read_text())
ns = i["namespace"]
actions = []
if detail.exists():
    for ln in detail.read_text().splitlines():
        x = json.loads(ln)
        actions.extend((x["method"] + " " + x["route"], x[k]) for k in ("start", "end"))
for name in ("initial", "baseline", "hold", "hold-end", "resumed", "after-repeat"):
    f = site / (name + ".json")
    if f.exists():
        x = json.loads(f.read_text())
        actions.append((name, x["now"]))
        if name == "resumed":
            actions.append(("恢复心跳", x["heartbeat"]))
if not actions:
    print("暂无实际操作分钟")
    sys.exit()
times = {}
for action, t in actions:
    times.setdefault(minute(dt(t)), set()).add(action)
a = min(times)
b = max(times) + timedelta(minutes=1)
f = f'datetime_geq:"{a:%Y-%m-%dT%H:%M:%SZ}",datetime_lt:"{b:%Y-%m-%dT%H:%M:%SZ}"'
cols = "dimensions{datetimeMinute namespaceId} max{memoryUsageBytes}"
where = f'namespaceId:"{ns}",' + f
body = f"m:durableObjectsPeriodicGroups(limit:1000,filter:{{{where}}}){{{cols}}} w:durableObjectsPeriodicGroups(limit:1000,filter:{{{f}}}){{{cols}}} c:durableObjectsInvocationsAdaptiveGroups(limit:1000,filter:{{{where}}}){{dimensions{{datetimeMinute namespaceId scriptVersion status}} sum{{requests}}}}"
raw = query('{viewer{accounts(filter:{accountTag:"' + account.id + '"}){' + body + "}}}")
assert not raw.get("errors"), raw.get("errors")
r = raw["data"]["viewer"]["accounts"][0]
samples = {}
calls = {}
for row in r["m"] + r["w"]:
    dim = row["dimensions"]
    t = minute(dt(dim["datetimeMinute"]))
    if dim["namespaceId"] == ns and t in times:
        samples[t] = max(samples.get(t, 0), row["max"]["memoryUsageBytes"])
for row in r["c"]:
    dim = row["dimensions"]
    t = minute(dt(dim["datetimeMinute"]))
    if dim["namespaceId"] == ns and t in times:
        calls.setdefault(t, []).append(
            dict(version=dim["scriptVersion"], status=dim["status"], requests=row["sum"]["requests"])
        )
result = []
for t in sorted(times):
    c = calls.get(t, [])
    versions = {x["version"] for x in c}
    result.append(
        dict(
            minute=t.isoformat(),
            actions=sorted(times[t]),
            memory_bytes=samples.get(t),
            invocations=c,
            matching=versions == {i["version"]} and bool(samples.get(t)),
        )
    )
if summary.exists():
    prev = {v["minute"]: v for v in json.loads(summary.read_text())["minutes"]}
    for j, v in enumerate(result):
        old = prev.get(v["minute"])
        if old and old["matching"] and not v["matching"]:
            result[j] = old
write(
    summary,
    dict(
        **i,
        as_of=datetime.now(UTC).isoformat(),
        minutes=result,
        peak_same_minute_bytes=max((v["memory_bytes"] for v in result if v["matching"]), default=None),
    ),
)
print("操作分钟", len(result), "同分钟同版本", sum(x["matching"] for x in result), "其余保留缺测")
