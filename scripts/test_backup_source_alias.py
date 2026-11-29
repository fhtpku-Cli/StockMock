"""仓库已有说明文件别名的真实备份及拒绝边界。"""

from pathlib import Path
import tarfile

import pytest

from test_backup_fixture import git, setup


@pytest.mark.parametrize("case", ["repo_alias", "other_alias", "parent", "target_is_link", "missing_target"])
def test_archive_document_alias(tmp_path: Path, case: str) -> None:
    fixture = setup(tmp_path)
    root = fixture.root
    content = "合成仓库说明。".encode()
    if case == "target_is_link":
        (root / "AGENTS.md").symlink_to("backend/.local-password")
    elif case != "missing_target":
        _ = (root / "AGENTS.md").write_bytes(content)
    alias = "OTHER.md" if case == "other_alias" else "CLAUDE.md"
    (root / alias).symlink_to("../outside" if case == "parent" else "AGENTS.md")
    _ = git(root, "add", ".")
    _ = git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "添加合成说明")
    created = fixture.create()
    if case != "repo_alias":
        assert created.returncode != 0
        assert fixture.inspect().returncode != 0
        return
    assert created.returncode == 0, created.stderr
    assert fixture.inspect().returncode == 0
    with tarfile.open(fixture.destination / "source.tar") as tar:
        assert all(m.isfile() or m.isdir() for m in tar.getmembers())
        for name in ("AGENTS.md", "CLAUDE.md"):
            member = tar.extractfile(name)
            assert member is not None and member.read() == content
