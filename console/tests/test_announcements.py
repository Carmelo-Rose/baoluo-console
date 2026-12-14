"""Approval isolation, access and media handoff through the announcement router."""
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

from fastapi import FastAPI
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import auth, announcements
from app.routes import announcement_routes as routes


class AnnouncementTests(unittest.TestCase):
    base = "/api/announcements"
    day = "2026-12-14"

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        for module in (announcements, routes):
            override = patch.object(module, "folder", return_value=self.path)
            override.start()
            self.addCleanup(override.stop)
        menus = patch.object(announcements.admin_accounts, "visible_menus", return_value=[announcements.MENU])
        self.menus = menus.start()
        self.addCleanup(menus.stop)
        self.app = FastAPI()
        self.app.include_router(routes.router)
        self.app.dependency_overrides[auth.require_session] = lambda: "editor"
        self.client = TestClient(self.app)
        self.addCleanup(self.client.close)
        self.url = self.base + "/" + self.day

    def upload(self, name, data):
        response = self.client.post(self.base + "/media", params={"name": name}, content=data)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()["hash"]

    def make(self):
        self.video = self.upload("demo.mp4", b"0000ftypisomfixture")
        self.poster = self.upload("poster.jpg", b"\xff\xd8\xffcover")
        self.edition = dict(revision=0, candidate="candidate-a", layout="card",
                            items=[dict(id=k, title=k, summary="intro", selected=k != "three",
                                        video=self.video, poster=self.poster) for k in ("one", "two", "three")])
        return self.put()

    def put(self):
        res = self.client.put(self.url, json=self.edition)
        self.assertEqual(res.status_code, 200, res.text)
        doc = res.json()
        self.edition["revision"] = doc["revision"]
        return doc

    def review(self, doc, idx, verdict, comment=""):
        item = doc["items"][idx]
        return self.client.post(self.url + "/decisions/" + item["id"],
                                json=dict(revision=doc["revision"], digest=item["digest"], verdict=verdict, comment=comment))

    def archive(self, doc):
        res = self.client.get(self.url + "/export", params={"revision": doc["revision"]})
        self.assertEqual(res.status_code, 200)
        return ZipFile(io.BytesIO(res.content))

    def test_only_approved_snapshot_is_exported_and_copy_change_expires_it(self):
        doc = self.make()
        self.assertEqual(self.review(doc, 2, "approve").status_code, 409)
        self.assertEqual(self.review(doc, 0, "rework").status_code, 422)
        approved = self.review(doc, 0, "approve").json()
        self.assertEqual(self.review(doc, 1, "approve").status_code, 409)
        reviewed = self.review(approved, 1, "rework", "调整字幕").json()
        endpoint = self.url + "/publication"
        self.assertEqual(self.client.get(endpoint, params={"revision": approved["revision"]}).status_code, 409)
        snapshot = self.client.get(endpoint, params={"revision": reviewed["revision"]}).json()
        self.assertEqual([r["status"] for r in snapshot["outcomes"]], ["approved", "rework", "unselected"])
        self.assertEqual(snapshot["outcomes"][0]["digest"], reviewed["items"][0]["digest"])
        self.assertNotIn("调整字幕", str(snapshot))
        with self.archive(reviewed) as archive:
            self.assertEqual(snapshot["pages"], json.loads(archive.read("release-demos.json"))[0]["pages"])
            self.assertEqual(len(archive.namelist()), 3)
            self.assertEqual([p["id"] for p in json.loads(archive.read("release-demos.json"))[0]["pages"]], ["one"])
        self.edition["revision"] = reviewed["revision"]
        self.edition["items"][0]["summary"] = "changed"
        updated = self.put()
        self.assertIsNone(updated["items"][0]["decision"])
        self.assertEqual(updated["items"][1]["decision"]["comment"], "调整字幕")
        previous = self.client.get(self.url + "/history/3").json()
        self.assertEqual(previous["items"][0]["decision"]["actor"], "editor")
        with self.archive(updated) as archive:
            self.assertEqual(archive.namelist(), ["release-demos.json"])
            self.assertEqual(json.loads(archive.read("release-demos.json")), [])

    def test_studio_reuse_across_dates_and_revocation(self):
        self.url = self.base + "/studio-one"
        approved = self.review(self.make(), 0, "approve").json()
        clip = approved["items"][0]
        pick = dict(origin="studio-one", id=clip["id"], digest=clip["digest"])
        day = self.base + "/" + self.day
        edition = dict(revision=0, candidate="b"*40, layout="dialog", items=[])
        self.assertEqual(self.client.put(day, json=edition).status_code, 200)
        self.assertEqual(self.client.post(day+"/select", json=dict(revision=1, picks=[pick,pick])).status_code, 409)
        bound = self.client.post(day+"/select", json=dict(revision=1, picks=[pick])).json()
        self.assertEqual(bound["items"][0]["decision"]["reviewedOn"], "candidate-a")
        edition.update(revision=2, candidate="c"*40, items=[self.edition["items"][0]])
        revised = self.client.put(day, json=edition).json()
        self.assertEqual(revised["items"][0]["decision"]["digest"], clip["digest"])
        endpoint = day+"/publication?revision=3"
        self.assertEqual(len(self.client.get(endpoint).json()["pages"]), 1)
        self.assertEqual(self.review(approved, 0, "rework", "换成片").status_code, 200)
        self.assertEqual(self.client.get(endpoint).json()["pages"], [])
        self.assertEqual(self.client.get(day+"/history/2").json()["items"][0]["digest"], pick["digest"])

    def test_receipt_is_explicit_idempotent_and_locks_released_revision(self):
        self.make()
        self.edition["candidate"] = "b"*40
        approved = self.review(self.put(), 0, "approve").json()
        clip = approved["items"][0]
        receipt = dict(revision=3, candidate="b"*40, digests={"one":clip["digest"]})
        self.assertEqual(self.client.get(self.base).json()["shipped"], [])
        endpoint = self.url+"/shipped"
        self.assertEqual(self.client.post(endpoint, json={**receipt,"digests":{"one":"f"*64}}).status_code, 409)
        result = self.client.post(endpoint, json=receipt)
        self.assertEqual(result.status_code, 200)
        self.assertEqual(self.client.post(endpoint, json=receipt).json(), result.json())
        self.assertEqual(self.review(approved, 0, "skip").status_code, 409)
        self.assertTrue(self.client.get(self.base).json()["versions"][0]["archived"])

    def test_access_and_upload_validation(self):
        self.assertEqual(self.client.post(self.base + "/media?name=demo.mp4", content=b"<html>").status_code, 415)
        doc = self.make()
        self.menus.return_value = []
        for path in ("", "/media/" + self.video, "/" + self.day + "/history", "/" + self.day + "/export?revision=1"):
            self.assertEqual(self.client.get(self.base + path).status_code, 403)
        self.assertEqual(self.review(doc, 0, "approve").status_code, 403)
        self.app.dependency_overrides.clear()
        self.assertEqual(self.client.get(self.base).status_code, 401)

    def test_reordering_preserves_decisions_but_corrupt_bytes_do_not_ship(self):
        approved = self.review(self.make(), 0, "approve").json()
        self.edition["revision"] = approved["revision"]
        self.edition["items"].reverse()
        doc = self.put()
        self.assertEqual(doc["items"][2]["decision"]["verdict"], "approve")
        (self.path / (self.video + ".mp4")).write_bytes(b"0000ftypisomchanged")
        with self.archive(doc) as archive:
            self.assertEqual(json.loads(archive.read("release-demos.json")), [])
        self.assertEqual(self.review(doc, 2, "approve").status_code, 409)
