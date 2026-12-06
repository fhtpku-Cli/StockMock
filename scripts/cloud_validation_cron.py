from datetime import UTC, datetime
import json

STAGING = "personal-dashboard-staging"
ORIGINAL = ["*/5 * * * *"]


def schedules(account, name):
    value = account.api("/workers/scripts/" + name + "/schedules")
    records = value["schedules"] if isinstance(value, dict) else value
    return sorted(item["cron"] for item in records)


def set_staging(account, expected, new):
    current = schedules(account, STAGING)
    if current == new:
        return
    if current != expected:
        raise RuntimeError("测试站的 Cron 已被其他操作更新")
    account.api("/workers/scripts/" + STAGING + "/schedules", "PUT", [{"cron": expr} for expr in new])
    if schedules(account, STAGING) != new:
        raise RuntimeError("测试站的 Cron 配置尚未回读确认")


def borrow(account, directory):
    used = sum(len(schedules(account, row["id"])) for row in account.api("/workers/scripts"))
    if used < 5:
        return
    if used != 5 or schedules(account, STAGING) != ORIGINAL:
        raise RuntimeError("可借用的测试站名额已变化")
    receipt = {"script": STAGING, "original": ORIGINAL, "started": datetime.now(UTC).isoformat()}
    with (directory / "borrow.json").open("x") as output:
        json.dump(receipt, output)
    set_staging(account, ORIGINAL, [])


def restore(account, directory):
    receipt = directory / "borrow.json"
    restored = directory / "staging-restored.json"
    if receipt.is_file() and not restored.exists():
        saved = json.loads(receipt.read_text())
        if saved["script"] != STAGING or saved["original"] != ORIGINAL:
            raise ValueError("借用回执与授权的测试站不符")
        set_staging(account, [], ORIGINAL)
        data = {"script": STAGING, "cron": ORIGINAL, "confirmed": datetime.now(UTC).isoformat()}
        restored.write_text(json.dumps(data))
