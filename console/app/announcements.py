"""Versioned, administrator-only announcement drafts and reviewed media."""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
from contextlib import contextmanager
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Literal

from fastapi import Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, model_validator

from . import admin_accounts, auth
from .config import get_config

MENU = "/baoluo/announcements"
SLUG = r"^[a-z0-9]+(-[a-z0-9]+)*$"
HASH = r"^[a-f0-9]{64}$"
TYPES = {"mp4": "video/mp4", "webm": "video/webm", "gif": "image/gif",
         "jpg": "image/jpeg", "png": "image/png", "webp": "image/webp"}


def reviewer(username: str = Depends(auth.require_session)) -> str:
    visible = admin_accounts.visible_menus(username)
    if visible is not None and MENU not in visible:
        raise HTTPException(403, "无版本公告管理权限")
    return username


def folder() -> Path:
    path = Path(get_config().database.path).parent / "announcements"
    path.mkdir(parents=True, exist_ok=True)
    return path


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def encode(value) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def fingerprint(value) -> str:
    return hashlib.sha256(encode(value).encode()).hexdigest()


@contextmanager
def database(write=False):
    conn = sqlite3.connect(folder() / "reviews.sqlite", timeout=10)
    conn.row_factory = sqlite3.Row
    try:
        conn.executescript("""
        CREATE TABLE IF NOT EXISTS releases(date TEXT PRIMARY KEY, revision INTEGER, body TEXT);
        CREATE TABLE IF NOT EXISTS media(hash TEXT PRIMARY KEY, ext TEXT, size INTEGER, name TEXT, actor TEXT, at TEXT);
        CREATE TABLE IF NOT EXISTS history(id INTEGER PRIMARY KEY, date TEXT, revision INTEGER, actor TEXT, at TEXT,
          action TEXT, feature TEXT, comment TEXT, body TEXT);
        CREATE INDEX IF NOT EXISTS by_version ON history(date,revision);
        CREATE TABLE IF NOT EXISTS shipped(date TEXT PRIMARY KEY, revision INTEGER, candidate TEXT,
          actor TEXT, at TEXT, digests TEXT);
        """)
        conn.execute("BEGIN IMMEDIATE" if write else "BEGIN")
        yield conn
        conn.commit()
    finally:
        conn.close()


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class Feature(Strict):
    id: str = Field(pattern=SLUG, max_length=90)
    title: str = Field(min_length=1, max_length=120)
    summary: str = Field(default="", max_length=500)
    titleEn: str = Field(default="", max_length=200)
    summaryEn: str = Field(default="", max_length=800)
    reason: str = Field(default="", max_length=1500)
    steps: list[str] = Field(default_factory=list, max_length=30)
    access: str = Field(default="", max_length=1500)
    estimate: str = Field(default="", max_length=300)
    source: str = Field(default="", max_length=120)
    entry: str = Field(default="", max_length=300)
    recipe: str = Field(default="manual", max_length=90, pattern=SLUG)
    mode: Literal["draft", "reuse", "live"] = "draft"
    selected: bool = False
    video: str | None = Field(default=None, pattern=HASH)
    poster: str | None = Field(default=None, pattern=HASH)
    sample: str | None = Field(default=None, pattern=HASH)
    action: Literal["none", "open", "template", "example"] = "none"
    templateId: str = Field(default="", max_length=100, pattern=r"^([a-z0-9]+(-[a-z0-9]+)*)?$")
    parameters: dict[str, str] = Field(default_factory=dict, max_length=30)

    @model_validator(mode="after")
    def valid(self):
        if re.fullmatch(r"con|prn|aux|nul|com[1-9]|lpt[1-9]", self.id):
            raise ValueError("保留的功能 ID")
        if self.action in ("template", "example") and not self.templateId:
            raise ValueError("请填写模板 ID")
        if self.action == "example" and not self.sample:
            raise ValueError("请上传示例图")
        if self.action != "example":
            self.sample = None
            self.parameters = {}
        if self.action not in ("template", "example"):
            self.templateId = ""
        if any(k in ("__proto__", "prototype", "constructor") or len(k) > 90 or len(v) > 2000 for k, v in self.parameters.items()):
            raise ValueError("示例参数无效")
        return self


class Edition(Strict):
    revision: int = Field(ge=0)
    candidate: str = Field(min_length=1, max_length=120)
    base: str = Field(default="", max_length=120)
    layout: Literal["card", "dialog"] = "card"
    items: list[Feature] = Field(max_length=80)

    @model_validator(mode="after")
    def unique(self):
        if len({i.id for i in self.items}) != len(self.items):
            raise ValueError("功能 ID 不能重复")
        return self


class Decision(Strict):
    revision: int
    digest: str = Field(pattern=HASH)
    verdict: Literal["approve", "rework", "skip"]
    comment: str = Field(default="", max_length=2000)


def work_key(day):
    if isinstance(day, date):
        return day.isoformat()
    if re.fullmatch(r"studio-[a-z0-9][a-z0-9-]{0,63}", day):
        return day
    try:
        if date.fromisoformat(day).isoformat() == day:
            return day
    except ValueError:
        pass
    raise HTTPException(422, "日期或制作批次无效")


def normalize(doc):
    # Preserve old verdicts only when the original signed fields still match.
    for item in doc["items"]:
        old = fingerprint([doc["date"], doc["candidate"], {k: item[k] for k in Feature.model_fields}])
        decision = item.get("decision")
        if item["digest"] == old:
            item["digest"] = identity(doc, item)
            if decision and decision.get("digest") == old:
                decision.update(digest=item["digest"], reviewedOn=doc["candidate"])
    return doc


def get(conn, day: str, revision: int | None = None):
    row = conn.execute("SELECT body FROM releases WHERE date=?", (day,)).fetchone()
    if not row:
        if revision == 0:
            return None
        raise HTTPException(404, "找不到版本")
    data = json.loads(row["body"])
    if revision is not None and revision != data["revision"]:
        raise HTTPException(409, "版本已由其他人更新，请刷新后重新操作")
    return normalize(data)


def asset(conn, key, verify=False):
    row = conn.execute("SELECT * FROM media WHERE hash=?", (key,)).fetchone()
    if not row:
        raise HTTPException(404, "找不到素材")
    path = folder() / (row["hash"] + "." + row["ext"])
    if path.is_symlink() or not path.is_file() or path.stat().st_size != row["size"]:
        raise HTTPException(409, "素材缺失或大小已变更")
    if verify:
        with path.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != key:
                raise HTTPException(409, "素材已被替换，请重新上传和审核")
    return path, row


def media_fields(conn, item, verify=False):
    for field in ("video", "poster", "sample"):
        key = item[field]
        if key:
            path, row = asset(conn, key, verify)
            if (field == "video") != (row["ext"] in ("mp4", "webm", "gif")):
                raise HTTPException(422, "素材类型不符")
            yield field, path


def identity(doc, item):
    return fingerprint({k: item[k] for k in (
        "id", "title", "titleEn", "summary", "summaryEn", "video", "poster",
        "action", "templateId", "parameters", "sample")})


def store(conn, doc, actor, event, feature="", comment=""):
    if conn.execute("SELECT 1 FROM shipped WHERE date=?", (doc["date"],)).fetchone():
        raise HTTPException(409, "已发布的版本已归档，请新建版本")
    doc["revision"] += 1
    doc.update(updated=now(), actor=actor)
    body = encode(doc)
    conn.execute("INSERT OR REPLACE INTO releases VALUES(?,?,?)", (doc["date"], doc["revision"], body))
    conn.execute("INSERT INTO history(date,revision,actor,at,action,feature,comment,body) VALUES(?,?,?,?,?,?,?,?)",
                 (doc["date"], doc["revision"], actor, doc["updated"], event, feature, comment, body))
    return doc


def edit(conn, day: date | str, payload: Edition, actor: str):
    key = work_key(day)
    old = get(conn, key, payload.revision)
    previous = {item["id"]: item for item in old["items"]} if old else {}
    doc = dict(payload.model_dump(), date=key)
    for item in doc["items"]:
        list(media_fields(conn, item))
        digest = identity(doc, item)
        prior = previous.get(item["id"], {})
        item.update(digest=digest, decision=prior.get("decision") if prior.get("digest") == digest else None)
        if not linked_valid(conn, item):
            item["decision"] = None
    return store(conn, doc, actor, "保存版本" if old else "创建版本")


def decide(conn, day, key, payload: Decision, actor):
    doc = get(conn, day, payload.revision)
    item = next((i for i in doc["items"] if i["id"] == key and i["selected"]), None)
    if not item or item["digest"] != payload.digest or identity(doc, item) != payload.digest:
        raise HTTPException(409, "选题或内容已变化，请重新审核")
    if payload.verdict == "approve":
        if not (item["video"] and item["poster"] and item["summary"]):
            raise HTTPException(422, "通过前需上传视频、封面并填写简介")
        list(media_fields(conn, item, True))
    if payload.verdict == "rework" and not payload.comment:
        raise HTTPException(422, "请填写返工意见")
    item["decision"] = dict(payload.model_dump(exclude={"revision"}), actor=actor, at=now(),
                            reviewedOn=doc["candidate"], recipe=item["recipe"], source=item["source"])
    return store(conn, doc, actor, {"approve": "采用", "skip": "跳过", "rework": "返工"}[payload.verdict], key, payload.comment)


class Pick(Strict):
    origin: str
    id: str = Field(pattern=SLUG)
    digest: str = Field(pattern=HASH)


class Selection(Strict):
    revision: int = Field(ge=1)
    picks: list[Pick] = Field(min_length=1, max_length=80)


class Shipped(Strict):
    revision: int = Field(ge=1)
    candidate: str = Field(pattern=r"^[a-f0-9]{40}$")
    digests: dict[str, str] = Field(min_length=1, max_length=80)


def approved_item(doc, item):
    decision = item.get("decision") or {}
    return (item["selected"] and decision.get("verdict") == "approve"
            and decision.get("digest") == item["digest"] == identity(doc, item))


def linked_valid(conn, item):
    decision = item["decision"] or {}
    origin = decision.get("origin")
    if not origin:
        return True
    doc = get(conn, origin)
    return any(i["id"] == item["id"] and approved_item(doc, i) and i["digest"] == item["digest"]
               and i["decision"]["at"] == decision["at"] for i in doc["items"])


def attach(conn, day, payload, actor):
    doc = get(conn, day, payload.revision)
    used = {i["id"] for i in doc["items"]}
    for pick in payload.picks:
        if pick.id in used or pick.origin == day or len(doc["items"]) >= 80:
            raise HTTPException(409, "当前版本已有同名功能或已达上限")
        source = get(conn, work_key(pick.origin))
        item = next((i for i in source["items"] if i["id"] == pick.id), None)
        if not item or item["digest"] != pick.digest or not approved_item(source, item) or item["decision"].get("origin"):
            raise HTTPException(409, "成片已变更或撤回，请刷新后重选")
        list(media_fields(conn, item, True))
        item["decision"].update(origin=pick.origin, originRevision=source["revision"])
        doc["items"].append(item)
        used.add(pick.id)
    return store(conn, doc, actor, "选入已审核演示", comment="、".join(p.id for p in payload.picks))
