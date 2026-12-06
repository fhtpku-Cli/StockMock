import json
import os
import re
import subprocess
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

WRANGLER = Path(__file__).resolve().parents[1] / "cloudflare/ledger-ts/node_modules/.bin/wrangler"
API = "https://api.cloudflare.com/client/v4"


def cli_json(*args):
    for attempt in range(3):
        try:
            result = subprocess.run([WRANGLER, *args, "--json"], capture_output=True, timeout=40, check=False)
            if result.returncode == 0:
                return json.loads(result.stdout)
            reason = f"退出码 {result.returncode}"
        except (subprocess.TimeoutExpired, ValueError) as exc:
            reason = type(exc).__name__
        if attempt < 2:
            time.sleep(2**attempt)
    raise RuntimeError(f"Wrangler {' '.join(args)} 失败，{reason}")


class Account:
    def __init__(self):
        identity = cli_json("whoami")
        accounts = identity.get("accounts", [])
        if not identity.get("loggedIn") or len(accounts) != 1:
            raise ValueError("需要已登录且唯一的 Cloudflare 账号")
        self.id = accounts[0]["id"]
        if not re.fullmatch("[a-f0-9]{32}", self.id):
            raise ValueError("Cloudflare 账号标识无效")
        auth = cli_json("auth", "token")
        self.token = next((auth[k] for k in ("token", "oauth_token", "api_token") if auth.get(k)), None)
        if not self.token:
            raise ValueError("Wrangler 未返回演练凭据")
        if self.api("/workers/subdomain")["subdomain"] != "personal-knowledge":
            raise ValueError("当前账号与已授权的 StockMock 测试站不符")
        if os.environ.get("CLOUDFLARE_ACCOUNT_ID", self.id) != self.id:
            raise ValueError("环境指定的 Cloudflare 账号不一致")

    def api(self, path, method="GET", payload=None):
        req = Request(
            f"{API}/accounts/{self.id}{path}",
            method=method,
            headers={"Authorization": "Bearer " + self.token, "Content-Type": "application/json"},
            data=json.dumps(payload).encode() if payload is not None else None,
        )
        for attempt in range(3):
            try:
                with urlopen(req, timeout=30) as response:
                    data = json.load(response)
                if not data["success"]:
                    raise RuntimeError("Cloudflare 控制面操作失败")
                return data["result"]
            except (OSError, URLError) as exc:
                if method != "GET" or attempt == 2:
                    raise
                if isinstance(exc, HTTPError) and exc.code not in (429, 500, 502, 503, 504):
                    raise
                time.sleep(2**attempt)
