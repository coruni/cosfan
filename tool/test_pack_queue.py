import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import pack_tool as tool


class QueueTests(unittest.TestCase):
    def setUp(self):
        self.root = tool.tk.Tk()
        self.root.withdraw()
        self.addCleanup(self.root.destroy)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.directory = Path(folder.name)
        with patch.object(tool, "config_path", return_value=self.directory / "config.json"), \
                patch.object(tool, "enable_file_drop", return_value=True):
            self.app = tool.App(self.root)
        self.app._start_pack = Mock()

    def add(self, name):
        path = self.directory / name
        path.touch()
        self.app.entries.append(str(path))
        return str(path)

    def test_mixed_batch(self):
        app = self.app
        missing = self.add("missing.zip")
        Path(missing).unlink()
        split = self.add("a.7z.002")
        ready = self.add("ready.zip")
        failed = self.add("failed.zip")
        app.pack_states[failed] = "处理失败"
        app._run()
        app._start_pack.assert_called_once_with([ready], clear_log=False)
        self.assertEqual(app.lst.set(split, "status"), "分卷不完整")
        self.assertEqual(app.lst.set(missing, "status"), "文件不存在")
        (self.directory / "a.7z.001").touch()
        app.lst.selection_set(split)
        app._run_selected()
        app._start_pack.assert_called_with([split], clear_log=False)

    def test_retry_and_clear(self):
        app = self.app
        ready = self.add("ready.zip")
        failed = self.add("failed.zip")
        app.pack_states[failed] = "处理失败"
        pending = self.add("pending.zip")
        app.pending[pending] = pending
        app._sync_list()
        app.lst.selection_set(failed)
        app._retry_selected()
        app._start_pack.assert_called_once_with([failed], source="失败重试", clear_log=False)
        with patch.object(tool.messagebox, "askyesno", side_effect=[False, True]):
            app._clear_entries()
            self.assertIn(ready, app.entries)
            app._clear_entries()
        self.assertEqual(app.entries, [failed, pending])
        self.assertTrue(Path(ready).exists())

    def test_download_blocks_only_its_own_group(self):
        app = self.app
        split = self.add("a.7z.001")
        (self.directory / "a.7z.002").touch()
        app._transfer_state(str(self.directory / "a.7z.003"), "下载中")
        ready = self.add("b.zip")
        app._run()
        app._start_pack.assert_called_once_with([ready], clear_log=False)
        self.assertIn(split, app.entries)
