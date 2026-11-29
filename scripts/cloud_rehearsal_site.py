"""创建、复核、回收一次性私有演练账本和带密钥的入口。"""

import argparse
import json
import os
import re
import secrets
import subprocess
import time
from pathlib import Path
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
WRANGLER = ROOT / "cloudflare/ledger-ts/node_modules/.bin/wrangler"
MARKET = "stockmock-marketdata-test"


def command(*args):
    return subprocess.check_output([WRANGLER, *args], text=True)


def api_client():
    credentials = json.loads(command("auth", "token", "--json"))
    token = next(credentials[k] for k in ("token", "oauth_token", "api_token") if credentials.get(k))
    accounts = set(re.findall(r"\b[0-9a-f]{32}\b", command("whoami")))
    if len(accounts) != 1:
        raise ValueError("需要唯一授权的 Cloudflare 测试账号")
    prefix = "https://api.cloudflare.com/client/v4/accounts/" + accounts.pop()

    def api(path, method="GET"):
        req = Request(prefix + path, method=method, headers={"Authorization": "Bearer " + token})
        with urlopen(req, timeout=45) as res:
            data = json.load(res)
        if not data["success"]:
            raise RuntimeError("Cloudflare 控制面操作失败")
        return data["result"]

    return api


def save(directory, name, value):
    (directory / name).write_text(json.dumps(value, ensure_ascii=False, indent=2))


def create(directory, api):
    directory.mkdir(mode=0o700, parents=True, exist_ok=False)
    base = "stockmock-replay-" + secrets.token_hex(5)
    ledger, gateway = base + "-do", base + "-gate"
    scripts = {s["id"] for s in api("/workers/scripts")}
    if {ledger, gateway} & scripts or MARKET not in scripts:
        raise ValueError("随机名称已占用或隔离行情服务不存在")
    origin = "https://" + gateway + "." + api("/workers/subdomain")["subdomain"] + ".workers.dev"
    save(directory, "owned.json", {"scripts": [ledger, gateway], "origin": origin})
    save(directory, "secret.json", {"REPLAY_ADMIN_KEY": secrets.token_urlsafe(48)})
    for i, name in enumerate([ledger, gateway]):
        observability = {"enabled": False, "head_sampling_rate": 0}
        cfg = {
            "name": name,
            "main": str(ROOT / "scripts" / ("cloud_rehearsal_gateway.ts" if i else "cloud_rehearsal_worker.ts")),
            "compatibility_date": "2026-11-01",
            "workers_dev": bool(i),
            "preview_urls": False,
            "observability": {
                **observability,
                "logs": {**observability, "invocation_logs": False},
                "traces": observability,
            },
        }
        if i:
            cfg["services"] = [{"binding": "LEDGER", "service": ledger}, {"binding": "MARKETDATA", "service": MARKET}]
        else:
            cfg.update(
                durable_objects={"bindings": [{"name": "REPLAY", "class_name": "Rehearsal"}]},
                migrations=[{"tag": "v1", "new_sqlite_classes": ["Rehearsal"]}],
            )
        save(directory, f"worker-{i}.json", cfg)
        subprocess.run(
            [
                WRANGLER,
                "deploy",
                "--config",
                directory / f"worker-{i}.json",
                "--secrets-file",
                directory / "secret.json",
            ],
            cwd=directory,
            check=True,
        )


def names(directory):
    ledger, gateway = json.loads((directory / "owned.json").read_text())["scripts"]
    if not re.fullmatch(r"stockmock-replay-[0-9a-f]{10}-do", ledger) or gateway != ledger.removesuffix("-do") + "-gate":
        raise ValueError("资源不属于独立演练")
    return ledger, gateway


def inspect_site(directory, api):
    ledger, gateway = names(directory)
    namespaces = [
        n
        for n in api("/workers/durable_objects/namespaces")
        if n["script"] == ledger and n["class"] == "Rehearsal" and n["use_sqlite"]
    ]
    if not (len(namespaces) == 1):
        raise ValueError("云端设置与演练所需的隔离配置不符")
    report = {"namespace": namespaces[0]["id"], "scripts": {}}
    for name in (ledger, gateway):
        path = "/workers/scripts/" + name
        public = api(path + "/subdomain")
        settings = api(path + "/settings")
        script_settings = api(path + "/script-settings")
        if not (not script_settings["logpush"] and not script_settings["tail_consumers"]):
            raise ValueError("云端设置与演练所需的隔离配置不符")
        obs = script_settings["observability"]
        if not (public["enabled"] == (name == gateway) and public["previews_enabled"] is False):
            raise ValueError("云端设置与演练所需的隔离配置不符")
        if obs is not None:
            if not (obs["enabled"] is False and obs["head_sampling_rate"] == 0):
                raise ValueError("云端设置与演练所需的隔离配置不符")
            for kind in ("logs", "traces"):
                if not (obs[kind]["enabled"] is False and obs[kind]["head_sampling_rate"] == 0):
                    raise ValueError("云端设置与演练所需的隔离配置不符")
        bindings = {b["name"]: b for b in settings["bindings"]}
        if not (bindings["REPLAY_ADMIN_KEY"]["type"] == "secret_text"):
            raise ValueError("云端设置与演练所需的隔离配置不符")
        if name == ledger:
            if not (
                set(bindings) == {"REPLAY_ADMIN_KEY", "REPLAY"}
                and bindings["REPLAY"]["type"] == "durable_object_namespace"
            ):
                raise ValueError("云端设置与演练所需的隔离配置不符")
        else:
            if not (set(bindings) == {"REPLAY_ADMIN_KEY", "LEDGER", "MARKETDATA"}):
                raise ValueError("云端设置与演练所需的隔离配置不符")
            if not (bindings["LEDGER"]["service"] == ledger and bindings["MARKETDATA"]["service"] == MARKET):
                raise ValueError("云端设置与演练所需的隔离配置不符")
        version = api(path + "/deployments")["deployments"][0]["versions"]
        report["scripts"][name] = {
            "version": version,
            "subdomain": public,
            "observability": obs,
            "logpush": script_settings["logpush"],
            "tail_consumers": script_settings["tail_consumers"],
            "bindings": sorted(bindings),
        }
    save(directory, "verified-settings.json", report)
    return ledger, gateway


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["create", "verify", "remove"])
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    d = args.directory.resolve()
    if d.is_relative_to(ROOT) and not d.is_relative_to(ROOT / ".omo"):
        parser.error("仓库内的私有文件必须置于 .omo/")
    api = api_client()
    if args.action == "create":
        create(d, api)
    if args.action != "remove":
        inspect_site(d, api)
    else:
        ledger, gateway = names(d)
        saved = json.loads((d / "verified-settings.json").read_text())
        scripts = {s["id"] for s in api("/workers/scripts")}
        namespaces = {n["id"] for n in api("/workers/durable_objects/namespaces") if n["script"] == ledger}
        if namespaces and namespaces != {saved["namespace"]}:
            raise ValueError("云端账本命名空间与已验证资源不一致")
        for name in (gateway, ledger):
            if name not in scripts:
                continue
            path = "/workers/scripts/" + name
            versions = api(path + "/deployments")["deployments"][0]["versions"]
            if versions != saved["scripts"][name]["version"]:
                raise ValueError("云端演练版本在验收后发生变化")
            api(path, "DELETE")
        for _ in range(15):
            scripts = {s["id"] for s in api("/workers/scripts")}
            namespaces = {n["script"] for n in api("/workers/durable_objects/namespaces")}
            if not {gateway, ledger} & scripts and ledger not in namespaces and MARKET in scripts:
                save(d, "removed.json", {"scripts_absent": 2, "namespace_absent": True, "market_retained": True})
                (d / "secret.json").unlink(missing_ok=True)
                return
            time.sleep(2)
        raise RuntimeError("回收结果尚未确认")


if __name__ == "__main__":
    main()
