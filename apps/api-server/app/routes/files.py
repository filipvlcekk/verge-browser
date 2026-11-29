import mimetypes

from fastapi import APIRouter, Depends, File, Query, UploadFile
from fastapi.responses import StreamingResponse

from app.deps import get_current_subject, require_sandbox
from app.schemas.common import ApiEnvelope, ok
from app.schemas.files import FileEntry, ReadFileResponse, WriteFileRequest, WriteFileResponse
from app.services.files import file_service

router = APIRouter(prefix="/sandbox/{sandbox_id}/files", tags=["files"], dependencies=[Depends(get_current_subject)])


@router.get("/list", response_model=ApiEnvelope[list[FileEntry]])
async def list_files(path: str = Query("/workspace"), sandbox=Depends(require_sandbox)) -> ApiEnvelope[list[FileEntry]]:
    return ok(file_service.list(sandbox, path))


@router.get("/read", response_model=ApiEnvelope[ReadFileResponse])
async def read_file(path: str = Query(...), sandbox=Depends(require_sandbox)) -> ApiEnvelope[ReadFileResponse]:
    return ok(ReadFileResponse(path=path, content=file_service.read_text(sandbox, path)))


@router.post("/write", response_model=ApiEnvelope[WriteFileResponse])
async def write_file(payload: WriteFileRequest, sandbox=Depends(require_sandbox)) -> ApiEnvelope[WriteFileResponse]:
    target = file_service.write_text(sandbox, payload.path, payload.content, payload.overwrite)
    return ok(WriteFileResponse(path=str(target)), message="file written")


@router.post("/upload", response_model=ApiEnvelope[WriteFileResponse])
async def upload_file(upload: UploadFile = File(...), sandbox=Depends(require_sandbox)) -> ApiEnvelope[WriteFileResponse]:
    target = await file_service.upload(sandbox, upload)
    return ok(WriteFileResponse(path=str(target)), message="file uploaded")


@router.get("/download")
async def download_file(path: str = Query(...), sandbox=Depends(require_sandbox)) -> StreamingResponse:
    # Stream the fd opened under the workspace checks instead of reopening the path (TOCTOU).
    fh, name, size = file_service.open_file(sandbox, path)

    def chunks():
        with fh:
            while chunk := fh.read(1024 * 1024):
                yield chunk

    media_type = mimetypes.guess_type(name)[0] or "application/octet-stream"
    return StreamingResponse(chunks(), media_type=media_type, headers={"content-length": str(size)})


@router.delete("", response_model=ApiEnvelope[dict[str, bool]])
async def delete_file(path: str = Query(...), sandbox=Depends(require_sandbox)) -> ApiEnvelope[dict[str, bool]]:
    file_service.delete(sandbox, path)
    return ok({"ok": True}, message="file deleted")
