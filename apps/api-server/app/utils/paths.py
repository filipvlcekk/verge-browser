import os
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from pathlib import Path, PurePosixPath


def workspace_relative(workspace: Path, user_path: str) -> Path:
    """Map a user path to a workspace-relative path lexically; symlinks are rejected later at open time."""
    raw = PurePosixPath(user_path)
    if raw.is_absolute():
        if raw.parts[:2] == ("/", "workspace"):
            raw = PurePosixPath(*raw.parts[2:])
        else:
            try:
                raw = raw.relative_to(workspace.resolve())
            except ValueError as exc:
                raise ValueError("path escapes workspace") from exc
    parts = [part for part in raw.parts if part not in ("", ".")]
    if ".." in parts:
        raise ValueError("path escapes workspace")
    return Path(*parts) if parts else Path(".")


@contextmanager
def open_workspace_dir(workspace: Path, rel_dir: Path, *, create: bool = False) -> Iterator[int]:
    """Yield a directory fd for rel_dir, walking each component with O_NOFOLLOW so a symlink cannot redirect it."""
    fd = os.open(workspace.resolve(), os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in rel_dir.parts:
            if part == ".":
                continue
            if create:
                with suppress(FileExistsError):
                    os.mkdir(part, dir_fd=fd)
            next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = next_fd
        yield fd
    finally:
        os.close(fd)
