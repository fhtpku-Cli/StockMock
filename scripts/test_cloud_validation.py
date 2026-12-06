import json
from subprocess import CompletedProcess
from unittest.mock import patch

import pytest

from cloud_validation_account import cli_json
from cloud_validation_cron import ORIGINAL, STAGING, borrow, restore


class CronAccount:
    def __init__(self):
        self.triggers = {STAGING: ORIGINAL.copy(), "unrelated": ["a", "b", "c", "d"]}
        self.lose_reply = False
        self.writes = []

    def api(self, path, method="GET", payload=None):
        if path == "/workers/scripts":
            return [{"id": name} for name in self.triggers]
        name = path.split("/")[3]
        if method == "PUT":
            assert name == STAGING
            self.triggers[name] = [row["cron"] for row in payload]
            self.writes.append(self.triggers[name])
            if self.lose_reply:
                self.lose_reply = False
                raise TimeoutError
        return {"schedules": [{"cron": value} for value in self.triggers[name]]}


def test_restores_only_staging_after_lost_reply(tmp_path):
    account = CronAccount()
    account.lose_reply = True
    with pytest.raises(TimeoutError):
        borrow(account, tmp_path)
    assert (tmp_path / "borrow.json").is_file()
    assert account.triggers[STAGING] == []
    restore(account, tmp_path)
    restore(account, tmp_path)
    assert account.writes == [[], ORIGINAL]
    assert json.loads((tmp_path / "staging-restored.json").read_text())["cron"] == ORIGINAL


def test_respects_spare_capacity_and_concurrent_changes(tmp_path):
    account = CronAccount()
    account.triggers["unrelated"].pop()
    borrow(account, tmp_path)
    assert account.writes == []
    account.triggers["unrelated"].append("d")
    borrow(account, tmp_path)
    account.triggers[STAGING] = ["0 * * * *"]
    with pytest.raises(RuntimeError, match="已被其他操作更新"):
        restore(account, tmp_path)
    assert account.writes == [[]]
    assert not (tmp_path / "staging-restored.json").exists()


def test_wrangler_transient_exit_retries_without_printing_credentials(capsys):
    responses = [
        CompletedProcess([], 1, stdout=b"", stderr=b"private"),
        CompletedProcess([], 0, stdout=b'{"loggedIn":true}', stderr=b""),
    ]
    with patch("cloud_validation_account.subprocess.run", side_effect=responses), patch("time.sleep"):
        assert cli_json("whoami") == {"loggedIn": True}
    captured = capsys.readouterr()
    assert captured.out == captured.err == ""
