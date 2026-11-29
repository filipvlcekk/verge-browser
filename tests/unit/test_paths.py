from pathlib import Path

import pytest

from app.utils.paths import open_workspace_dir, workspace_relative


def test_workspace_relative_accepts_relative_path() -> None:
    assert workspace_relative(Path("/tmp/workspace"), "a/b.txt") == Path("a/b.txt")


def test_workspace_relative_rejects_escape() -> None:
    with pytest.raises(ValueError):
        workspace_relative(Path("/tmp/workspace"), "../etc/passwd")
    with pytest.raises(ValueError):
        workspace_relative(Path("/tmp/workspace"), "/workspace/../cloak-state/license.key")


def test_workspace_relative_accepts_workspace_absolute_path() -> None:
    assert workspace_relative(Path("/tmp/workspace"), "/workspace/a/b.txt") == Path("a/b.txt")


def test_workspace_relative_accepts_host_path_inside_workspace(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    assert workspace_relative(workspace, str(workspace.resolve() / "a.txt")) == Path("a.txt")
    with pytest.raises(ValueError):
        workspace_relative(workspace, "/etc/passwd")


def test_open_workspace_dir_refuses_symlinked_directory(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    (workspace / "escape").symlink_to(outside, target_is_directory=True)
    with pytest.raises(OSError):
        with open_workspace_dir(workspace, Path("escape")):
            pass
