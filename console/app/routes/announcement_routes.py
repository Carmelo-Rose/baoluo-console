"""BC owns review state. Only approved files enter the handoff archive."""
import hashlib
import json
import os
from datetime import date
from pathlib import Path
from tempfile import NamedTemporaryFile, SpooledTemporaryFile
from zipfile import ZipFile

from fastapi import APIRouter, Depends, HTTPException, Request, Query
from fastapi.responses import FileResponse, StreamingResponse
from starlette.concurrency import run_in_threadpool

from ..announcements import (
    Decision, Edition, TYPES, asset, database, decide, edit, encode, folder, get,
    identity, media_fields, now, reviewer,
)

router = APIRouter(prefix="/api/announcements", dependencies=[Depends(reviewer)])
PRIVATE = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}


@router.get("")
def overview():
    with database() as conn:
        versions = [json.loads(r[0]) for r in conn.execute("SELECT body FROM releases ORDER BY date DESC")]
        media = [dict(r) for r in conn.execute("SELECT * FROM media ORDER BY at DESC")]
        return {"versions": versions, "media": media}


@router.get("/media/{key}")
def serve(key: str):
    with database() as conn:
        path, row = asset(conn, key)
        return FileResponse(path, media_type=TYPES[row["ext"]], headers=PRIVATE)


def detect(data: bytes):
    if data[4:8] == b"ftyp" and data[8:12] not in (b"avif", b"heic"):
        return "mp4"
    if data.startswith(b"\x1aE\xdf\xa3") and b"webm" in data:
        return "webm"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "gif"
    if data.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return "webp"
    raise HTTPException(415, "仅支持 MP4、WebM、GIF、JPEG、PNG 和 WebP")


def ingest(tmp: Path, key: str, name: str, actor: str):
    with tmp.open("rb") as stream:
        ext = detect(stream.read(128))
    size = tmp.stat().st_size
    if ext in ("jpg", "png", "webp") and size > 12 * 1024 * 1024:
        raise HTTPException(413, "图片不能超过 12 MB")
    with database(True) as conn:
        os.replace(tmp, folder() / (key + "." + ext))
        conn.execute("INSERT OR IGNORE INTO media VALUES (?,?,?,?,?,?)",
                     (key, ext, size, name.replace("\\", "/").split("/")[-1], actor, now()))
        return dict(conn.execute("SELECT * FROM media WHERE hash=?", (key,)).fetchone())


@router.post("/media")
async def upload(request: Request, name: str = Query(min_length=1, max_length=250), actor: str = Depends(reviewer)):
    sha = hashlib.sha256()
    size = 0
    with NamedTemporaryFile(dir=folder(), delete=False) as stream:
        tmp = Path(stream.name)
    try:
        with tmp.open("wb") as out:
            async for chunk in request.stream():
                size += len(chunk)
                if size > 100 * 1024 * 1024:
                    raise HTTPException(413, "视频不能超过 100 MB")
                sha.update(chunk)
                await run_in_threadpool(out.write, chunk)
        return await run_in_threadpool(ingest, tmp, sha.hexdigest(), name, actor)
    finally:
        tmp.unlink(missing_ok=True)


@router.put("/{day}")
def save(day: date, payload: Edition, actor: str = Depends(reviewer)):
    with database(True) as conn:
        return edit(conn, day, payload, actor)


@router.post("/{day}/decisions/{key}")
def review(day: date, key: str, payload: Decision, actor: str = Depends(reviewer)):
    with database(True) as conn:
        return decide(conn, day.isoformat(), key, payload, actor)


@router.get("/{day}/history")
def history(day: date):
    with database() as conn:
        return [dict(r) for r in conn.execute(
            "SELECT revision,actor,at,action,feature,comment FROM history WHERE date=? ORDER BY revision DESC",
            (day.isoformat(),))]


@router.get("/{day}/history/{revision}")
def previous(day: date, revision: int):
    with database() as conn:
        row = conn.execute("SELECT body FROM history WHERE date=? AND revision=?", (day.isoformat(), revision)).fetchone()
        if not row:
            raise HTTPException(404, "版本记录不存在")
        return json.loads(row[0])


def publication(doc, conn, archive=None):
    pages = []
    outcomes = []
    for item in doc["items"]:
        decision = item["decision"] or {}
        outcome = {"id": item["id"], "status": "unselected"}
        outcomes.append(outcome)
        if not item["selected"]:
            continue
        outcome["status"] = decision.get("verdict", "pending")
        if outcome["status"] != "approve":
            continue
        outcome["status"] = "stale"
        if decision.get("digest") != identity(doc, item):
            continue
        outcome["status"] = "missing-media"
        try:
            media = dict(media_fields(conn, item, True))
        except (HTTPException, OSError):
            continue
        if not {"video", "poster"}.issubset(media) or (item["action"] == "example" and "sample" not in media):
            continue
        page = {"id": item["id"], "video": media["video"].name, "poster": media["poster"].name}
        for field in ("title", "summary"):
            page[field] = {"zh": item[field]}
            if item[field + "En"]:
                page[field]["en"] = item[field + "En"]
        if item["action"] != "none":
            action = {"kind": item["action"]}
            if item["templateId"]:
                action["templateId"] = item["templateId"]
            if item["action"] == "example":
                action.update(imageUrl=media["sample"].name, parameters=item["parameters"])
            page["action"] = action
        if archive is not None:
            for path in set(media.values()):
                archive.write(path, f"release-media/{doc['date']}/{item['id']}/{path.name}")
        outcome.update(status="approved", digest=decision["digest"], at=decision["at"], actor=decision["actor"])
        pages.append(page)
    return dict(date=doc["date"], candidate=doc["candidate"], revision=doc["revision"],
                mode=doc["layout"], pages=pages, outcomes=outcomes)


@router.get("/{day}/publication")
def publishable(day: date, revision: int = Query(ge=1)):
    """Pin the current review. Never send draft copy, review comments or rejected files."""
    from fastapi.responses import JSONResponse
    with database() as conn:
        return JSONResponse(publication(get(conn, day.isoformat(), revision), conn), headers=PRIVATE)


@router.get("/{day}/export")
def export(day: date, revision: int = Query(ge=1)):
    stream = SpooledTemporaryFile(max_size=8 * 1024 * 1024)
    try:
        with database() as conn, ZipFile(stream, "w") as archive:
            doc = get(conn, day.isoformat(), revision)
            snapshot = publication(doc, conn, archive)
            demos = [{k: snapshot[k] for k in ("date", "mode", "pages")}] if snapshot["pages"] else []
            archive.writestr("release-demos.json", encode(demos))
        stream.seek(0)
    except Exception:
        stream.close()
        raise

    def chunks():
        with stream:
            while data := stream.read(256 * 1024):
                yield data

    return StreamingResponse(chunks(), media_type="application/zip", headers={
        **PRIVATE, "Content-Disposition": f'attachment; filename="release-{day}-r{revision}.zip"'})
