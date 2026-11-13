import os
import pathlib
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

_test_data = tempfile.TemporaryDirectory(prefix="bc-procman-test-")
os.environ["CONSOLE_AGENT_DATA_DIR"] = _test_data.name
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "agent"))
import procman


class CheckStatusTests(unittest.TestCase):
    def setUp(self):
        self.proj = SimpleNamespace(id="svc", port=3080)
        self.patches = [
            patch.object(procman, "_pid_alive", return_value=True),
            patch.object(procman, "_save_state"),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()
        procman._state = {}

    def _run(self, entry, owner, ancestor=False):
        procman._state = {"svc": entry}
        with patch.object(procman, "_find_port_owner", return_value=owner), \
                patch.object(procman, "_is_ancestor", return_value=ancestor):
            return procman.check_status(self.proj)

    def test_external_record_follows_new_port_owner(self):
        result = self._run({"pid": 4464, "create_time": 1.0, "external": True}, owner=20380)
        self.assertEqual(result, {"status": "running", "pid": 20380, "external": True, "message": None})
        self.assertEqual(procman._state["svc"]["pid"], 20380)
        self.assertTrue(procman._state["svc"]["external"])

    def test_own_record_still_reports_conflict(self):
        result = self._run({"pid": 100, "create_time": 1.0, "external": False}, owner=200)
        self.assertEqual(result["status"], "conflict")
        self.assertEqual(result["pid"], 100)
        self.assertEqual(procman._state["svc"]["pid"], 100)

    def test_same_owner_is_still_running(self):
        result = self._run({"pid": 100, "create_time": 1.0, "external": False}, owner=100)
        self.assertEqual(result["status"], "running")
        self.assertEqual(result["pid"], 100)

    def test_child_process_owning_port_is_not_conflict(self):
        result = self._run({"pid": 100, "create_time": 1.0, "external": False}, owner=200, ancestor=True)
        self.assertEqual(result["status"], "running")
        self.assertEqual(result["pid"], 100)


if __name__ == "__main__":
    unittest.main()
