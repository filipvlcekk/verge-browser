from __future__ import annotations

import errno
import os
import secrets
import stat
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import BinaryIO

from fastapi import HTTPException, UploadFile, status

from app.config import get_settings
from app.models.sandbox import SandboxRecord
from app.schemas.files import FileEntry
from app.utils.paths import open_workspace_dir, workspace_relative

# The workspace is writable by the runtime container, so every open is done relative to a directory fd with
# O_NOFOLLOW: a symlink planted by the container cannot redirect API reads or writes outside the workspace.
_READ_FLAGS = os.O_RDONLY | os.O_NOFOLLOW


def _relative(sandbox: SandboxRecord, path: str) -> Path:
    try:
        return workspace_relative(sandbox.workspace_dir, path)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="path escapes workspace") from exc


@contextmanager
def _dir(sandbox: SandboxRecord, rel_dir: Path, *, create: bool = False, missing: str = "path not found") -> Iterator[int]:
    try:
        with open_workspace_dir(sandbox.workspace_dir, rel_dir, create=create) as dir_fd:
            yield dir_fd
    except FileNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=missing) from exc
    except OSError as exc:
        if exc.errno in {errno.ELOOP, errno.ENOTDIR}:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="path must not traverse symlinks") from exc
        raise


def _open_regular(dir_fd: int, name: str, flags: int, mode: int = 0o644) -> int:
    try:
        fd = os.open(name, flags | os.O_NOFOLLOW, mode, dir_fd=dir_fd)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="file not found") from exc
    except OSError as exc:
        if exc.errno in {errno.ELOOP, errno.EISDIR}:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="file not found") from exc
        raise
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="file not found")
    return fd


class FileService:
    def list(self, sandbox: SandboxRecord, path: str) -> list[FileEntry]:
        rel = _relative(sandbox, path)
        root = sandbox.workspace_dir.resolve()
        entries = []
        with _dir(sandbox, rel) as dir_fd:
            with os.scandir(dir_fd) as items:
                for item in sorted(items, key=lambda entry: (not entry.is_dir(follow_symlinks=False), entry.name)):
                    item_stat = item.stat(follow_symlinks=False)
                    entries.append(
                        FileEntry(
                            name=item.name,
                            path=str(root / rel / item.name),
                            size=item_stat.st_size,
                            is_dir=item.is_dir(follow_symlinks=False),
                            modified_at=datetime.fromtimestamp(item_stat.st_mtime, tz=timezone.utc),
                        )
                    )
        return entries

    def read_text(self, sandbox: SandboxRecord, path: str) -> str:
        rel = _relative(sandbox, path)
        with _dir(sandbox, rel.parent, missing="file not found") as dir_fd:
            fd = _open_regular(dir_fd, rel.name, _READ_FLAGS)
        with os.fdopen(fd, encoding="utf-8") as fh:
            return fh.read()

    def write_text(self, sandbox: SandboxRecord, path: str, content: str, overwrite: bool) -> Path:
        rel = _relative(sandbox, path)
        if rel == Path("."):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="path must name a file")
        with _dir(sandbox, rel.parent, create=True) as dir_fd:
            try:
                os.stat(rel.name, dir_fd=dir_fd, follow_symlinks=False)
                exists = True
            except FileNotFoundError:
                exists = False
            if exists and not overwrite:
                raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="file exists")
            tmp_name = f".{rel.name}.{secrets.token_hex(6)}.tmp"
            fd = os.open(tmp_name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644, dir_fd=dir_fd)
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as fh:
                    fh.write(content)
                # rename(2) replaces the destination entry itself, never a symlink's target.
                os.rename(tmp_name, rel.name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
            except BaseException:
                os.unlink(tmp_name, dir_fd=dir_fd)
                raise
        return sandbox.workspace_dir.resolve() / rel

    async def upload(self, sandbox: SandboxRecord, upload: UploadFile) -> Path:
        settings = get_settings()
        name = Path(upload.filename or "upload.bin").name or "upload.bin"
        rel = sandbox.uploads_dir.relative_to(sandbox.workspace_dir) / name
        size = 0
        with _dir(sandbox, rel.parent, create=True) as dir_fd:
            fd = _open_regular(dir_fd, name, os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
            with os.fdopen(fd, "wb") as fh:
                while chunk := await upload.read(1024 * 1024):
                    size += len(chunk)
                    if size > settings.file_upload_limit_bytes:
                        os.unlink(name, dir_fd=dir_fd)
                        raise HTTPException(status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, detail="upload too large")
                    fh.write(chunk)
        return sandbox.workspace_dir.resolve() / rel

    def delete(self, sandbox: SandboxRecord, path: str) -> None:
        rel = _relative(sandbox, path)
        if rel == Path("."):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="cannot delete the workspace root")
        with _dir(sandbox, rel.parent) as dir_fd:
            try:
                entry = os.stat(rel.name, dir_fd=dir_fd, follow_symlinks=False)
                if stat.S_ISDIR(entry.st_mode):
                    os.rmdir(rel.name, dir_fd=dir_fd)
                else:
                    os.unlink(rel.name, dir_fd=dir_fd)
            except FileNotFoundError as exc:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="path not found") from exc

    def open_file(self, sandbox: SandboxRecord, path: str) -> tuple[BinaryIO, str, int]:
        rel = _relative(sandbox, path)
        with _dir(sandbox, rel.parent, missing="file not found") as dir_fd:
            fd = _open_regular(dir_fd, rel.name, _READ_FLAGS)
        return os.fdopen(fd, "rb"), rel.name, os.fstat(fd).st_size


file_service = FileService()
