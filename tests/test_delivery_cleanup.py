import tempfile
import unittest
from pathlib import Path

from tool.delivery_cleanup import cleanup_after_delivery, web_dir_for_output


class DeliveryCleanupTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.output = self.root / "set.7z.lz4"
        self.output.write_bytes(b"archive")
        self.web = self.root / "set_web"
        (self.web / "nested").mkdir(parents=True)
        (self.web / "001.avif").write_bytes(b"avif")
        (self.web / "nested" / "002.avif").write_bytes(b"avif")

    def test_delivered_deletes_output_and_web_copy(self):
        logs = []
        removed = cleanup_after_delivery(self.output, self.web, delivered=True, log=logs.append)
        self.assertEqual(removed, [self.output, self.web])
        self.assertFalse(self.output.exists())
        self.assertFalse(self.web.exists())
        self.assertTrue(any("已删除成品" in line for line in logs))
        self.assertTrue(any("已删除web 副本" in line for line in logs))

    def test_not_fully_delivered_keeps_output_and_web_copy(self):
        logs = []
        removed = cleanup_after_delivery(self.output, self.web, delivered=False, log=logs.append)
        self.assertEqual(removed, [])
        self.assertTrue(self.output.exists())
        self.assertTrue((self.web / "001.avif").exists())
        self.assertIn("保留 web 副本和成品", logs[0])

    def test_missing_web_dir_is_ignored(self):
        removed = cleanup_after_delivery(self.output, self.root / "absent_web", delivered=True)
        self.assertEqual(removed, [self.output])
        self.assertFalse(self.output.exists())

    def test_web_dir_for_output_derives_sibling(self):
        self.assertEqual(web_dir_for_output(self.output), self.web)
        self.assertEqual(web_dir_for_output(Path("/tmp/a b.7z.lz4")), Path("/tmp/a b_web"))


if __name__ == "__main__":
    unittest.main()
