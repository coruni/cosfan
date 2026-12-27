import queue
import unittest
from unittest.mock import Mock

from tool.pack_tool import App, PackQueue


class PackQueueTests(unittest.TestCase):
    def setUp(self):
        self.app = App.__new__(App)
        self.app.q = queue.Queue()
        self.finished = []

        def process(entry, *args):
            self.finished.append(entry)
            return entry != "first"

        self.app._process_entry = process

    def test_manual_order_after_failure(self):
        self.app._worker(PackQueue(["first", "second"]), *([None] * 11))
        self.assertEqual(self.finished, ["first", "second"])

    def test_stream_finishes_local_before_downloads(self):
        stream = PackQueue(["first"], streaming=True)
        for item in ("second", "third", None):
            stream.put(item)
        self.app._worker(stream, *([None] * 11))
        self.assertEqual(self.finished, ["first", "second", "third"])

    def test_priority_only_moves_waiting_items(self):
        tasks = PackQueue(["first", "second", "third", "fourth"])
        self.assertEqual(tasks.get(), "first")
        self.assertFalse(tasks.prioritize("first"))
        self.assertFalse(tasks.put("first"))
        self.assertTrue(tasks.prioritize("third"))
        self.assertEqual(list(iter(tasks.get, None)), ["third", "second", "fourth"])

    def test_retry_one_ignores_multi_selection(self):
        app = self.app
        app.lst = Mock()
        app.lst.selection.return_value = ["first", "second"]
        app.retrying = set()
        app.pending = {}
        app.transfers = {}
        app.running = app.tg_monitoring = False
        app.pack_states = dict.fromkeys(["first", "second"], "处理失败")
        app._start_pack = Mock()
        app._retry_selected("second")
        app._start_pack.assert_called_once_with(["second"], source="失败重试", clear_log=False)

    def test_remaining_includes_active_and_retried_items(self):
        app = self.app
        app.lst = Mock()
        app.var_count = Mock()
        app.entries = ["first", "second", "third", "download"]
        app.transfers = {"download": "等待下载"}
        app.pack_states = {"first": "处理失败", "second": "处理中"}
        app._queue_count()
        app.var_count.set.assert_called_with("下载 1 · 剩余 2 个条目 · 失败 1")
        app._mark_queued(["first"])
        app.var_count.set.assert_called_with("下载 1 · 剩余 3 个条目")
