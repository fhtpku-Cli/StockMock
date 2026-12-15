import json
from pathlib import Path

import pytest

from scripts import cloud_backup, cloud_backup_weekly


def keyfile(tmp_path: Path, mode: int) -> Path:
    path = tmp_path / "keys.json"
    path.write_text(json.dumps({"STOCKMOCK_BACKUP_KEY": "secret-value"}))
    path.chmod(mode)
    return path


def test_success_logs_ok_without_secret(tmp_path, monkeypatch):
    calls = []
    monkeypatch.setattr(cloud_backup, "collect", lambda site, directory: calls.append((site, directory)))
    target = tmp_path / "out"
    cloud_backup_weekly.run(keyfile(tmp_path, 0o600), target, "https://example.invalid")
    assert calls == [("https://example.invalid", target)]
    text = (target / "weekly.log").read_text()
    assert text.strip().endswith(" ok") and "secret-value" not in text
    assert (target / "weekly.log").stat().st_mode & 0o077 == 0


def test_loose_key_permissions_fail_and_log(tmp_path, monkeypatch):
    monkeypatch.setattr(cloud_backup, "collect", lambda *a: pytest.fail("不应下载"))
    target = tmp_path / "out"
    with pytest.raises(SystemExit):
        cloud_backup_weekly.run(keyfile(tmp_path, 0o644), target, "https://example.invalid")
    assert (target / "weekly.log").read_text().strip().endswith("failed PermissionError")


def test_download_error_logs_type_only(tmp_path, monkeypatch):
    def broken(site, directory):
        raise OSError("https://example.invalid secret-value")

    monkeypatch.setattr(cloud_backup, "collect", broken)
    target = tmp_path / "out"
    with pytest.raises(SystemExit):
        cloud_backup_weekly.run(keyfile(tmp_path, 0o600), target, "https://example.invalid")
    text = (target / "weekly.log").read_text()
    assert text.strip().endswith("failed OSError") and "secret-value" not in text
