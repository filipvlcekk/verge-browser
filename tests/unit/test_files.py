from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.services.files import file_service


@pytest.fixture
def sandbox(tmp_path: Path):
    workspace = tmp_path / "workspace"
    (workspace / "uploads").mkdir(parents=True)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.txt").write_text("host-secret")
    return SimpleNamespace(workspace_dir=workspace, uploads_dir=workspace / "uploads", outside=outside)


def test_read_refuses_symlinked_file(sandbox) -> None:
    (sandbox.workspace_dir / "link.txt").symlink_to(sandbox.outside / "secret.txt")
    with pytest.raises(HTTPException) as exc:
        file_service.read_text(sandbox, "link.txt")
    assert exc.value.status_code == 404


def test_write_replaces_planted_symlink_instead_of_following_it(sandbox) -> None:
    (sandbox.workspace_dir / "note.txt").symlink_to(sandbox.outside / "secret.txt")
    file_service.write_text(sandbox, "/workspace/note.txt", "hello", overwrite=True)
    assert (sandbox.outside / "secret.txt").read_text() == "host-secret"
    assert not (sandbox.workspace_dir / "note.txt").is_symlink()
    assert file_service.read_text(sandbox, "note.txt") == "hello"


def test_write_refuses_symlinked_directory(sandbox) -> None:
    (sandbox.workspace_dir / "escape").symlink_to(sandbox.outside, target_is_directory=True)
    with pytest.raises(HTTPException) as exc:
        file_service.write_text(sandbox, "escape/pwned.txt", "x", overwrite=True)
    assert exc.value.status_code == 400
    assert not (sandbox.outside / "pwned.txt").exists()


def test_round_trip_list_open_delete(sandbox) -> None:
    file_service.write_text(sandbox, "dir/a.txt", "abc", overwrite=False)
    with pytest.raises(HTTPException) as exc:
        file_service.write_text(sandbox, "dir/a.txt", "abc", overwrite=False)
    assert exc.value.status_code == 409
    assert [entry.name for entry in file_service.list(sandbox, "/workspace/dir")] == ["a.txt"]
    fh, name, size = file_service.open_file(sandbox, "dir/a.txt")
    with fh:
        assert (fh.read(), name, size) == (b"abc", "a.txt", 3)
    file_service.delete(sandbox, "dir/a.txt")
    assert file_service.list(sandbox, "dir") == []
