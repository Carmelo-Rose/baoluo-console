"""Focused unit coverage for read-only delivery checker helpers.

Run explicitly with: python -m unittest tools.release.test_product_delivery_check
"""
import importlib.util
import tempfile
import unittest
from pathlib import Path

MODULE_PATH = Path(__file__).with_name("product_delivery_check.py")
SPEC = importlib.util.spec_from_file_location("product_delivery_check", MODULE_PATH)
checker = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(checker)


class DeliveryCheckerTests(unittest.TestCase):
    def test_file_tree_uses_relative_paths_and_detects_changed_bytes(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "tree"
            root.mkdir()
            (root / "index.html").write_text("react", encoding="utf-8")
            first = checker.file_tree(root)
            self.assertIn("index.html", first)
            self.assertEqual(64, len(first["index.html"]))
            (root / "index.html").write_text("changed", encoding="utf-8")
            self.assertNotEqual(first, checker.file_tree(root))

    def test_artifact_argument_keeps_windows_paths(self):
        name, source, target = checker.parse_artifact(
            r"gateway=D:\build\dist\bin.js=>D:\service\gateway\dist\bin.js"
        )
        self.assertEqual("gateway", name)
        self.assertEqual(Path(r"D:\build\dist\bin.js"), source)
        self.assertEqual(Path(r"D:\service\gateway\dist\bin.js"), target)

    def test_http_unauthorized_is_a_reachable_route_status(self):
        self.assertIn(401, checker.OK_HTTP)
        self.assertNotIn(404, checker.OK_HTTP)

    def test_missing_directory_produces_empty_tree(self):
        with tempfile.TemporaryDirectory() as temp:
            self.assertEqual({}, checker.file_tree(Path(temp) / "not-built"))


if __name__ == "__main__":
    unittest.main()
