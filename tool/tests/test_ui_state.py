"""界面状态机测试：不弹窗、不联网，只验「事件 → 表格行」与设置读写。

Pyzed 的 view() 需要渲染环境，这里只测状态层（App 的字段与处理方法）：
界面本身画得对不对靠 `python -m app.ui.app` 手动看，逻辑对错靠这组断言。
"""

from __future__ import annotations

import unittest

from app.core.events import Event, EventType, Level
from app.ui.app import CollectionApp


class UiStateTest(unittest.TestCase):
    def setUp(self) -> None:
        self.app = CollectionApp()
        self.app.rows.clear()
        self.app.selected = None
        self.app._by_origin.clear()
        self.app._by_name.clear()

    # ---------------------------------------------------------------- 队列

    def test_add_rows_dedupes_and_clears_input(self) -> None:
        self.app.set_kind("百度分享链接")
        for text in ("https://pan.baidu.com/s/1a", "https://pan.baidu.com/s/1a", "https://pan.baidu.com/s/2b"):
            self.app.set_add_text(text)
            self.app.add_source()

        self.assertEqual(len(self.app.rows), 2)
        self.assertEqual(self.app.add_text, "")
        self.assertEqual(self.app.rows[0].kind, "baidu_share")

    def test_add_rows_splits_lines(self) -> None:
        self.app.set_kind("local")
        self.app.set_add_text("C:\\a\\b\n\n D:\\c.7z \n")
        self.app.add_source()
        self.assertEqual([row.origin for row in self.app.rows], ["C:\\a\\b", "D:\\c.7z"])

    def test_remove_and_clear(self) -> None:
        self.app.set_add_text("C:\\a")
        self.app.add_source()
        self.app.set_add_text("C:\\b")
        self.app.add_source()

        first = self.app.rows[0]
        self.app.select_row(first)
        self.app.remove_row(first.id)
        self.assertEqual(len(self.app.rows), 1)
        self.assertIsNone(self.app.selected)

        self.app.clear_rows()
        self.assertEqual(self.app.rows, [])

    # ---------------------------------------------------------------- 事件

    def _run_events(self) -> None:
        origin = self.app.rows[0].origin
        events = [
            Event(EventType.STAGE_START, {"stage": "collect", "label": "采集", "index": 1, "total": 13}),
            Event(EventType.STAGE_END, {"stage": "collect", "ok": True, "status": "ok", "detail": "2 项"}),
            Event.item("第一套", "running", source=origin),
            Event(EventType.STAGE_START, {"stage": "pack", "label": "打包", "index": 7, "total": 13}, source=origin),
            Event(EventType.PROGRESS, {"percent": 50, "stage": "pack", "detail": "620 MB"}, source=origin),
            Event(EventType.STAGE_END, {"stage": "pack", "ok": True, "status": "ok", "detail": "1.2 GB"}, source=origin),
            Event.item("第一套", "ok", "已上传", source=origin),
        ]
        for event in events:
            self.app.bridge.push(event)
        self.app.update(("__bridge__",))

    def test_events_drive_row_and_stage_state(self) -> None:
        self.app.set_add_text("E:\\work\\pack.7z")
        self.app.add_source()
        self._run_events()

        row = self.app.rows[0]
        self.assertEqual(row.status, "完成")
        self.assertEqual(row.percent, 1.0)
        self.assertEqual(row.detail, "已上传")
        self.assertEqual(self.app.stages["pack"].status, "ok")
        self.assertEqual(self.app.stages["collect"].status, "ok")
        self.assertAlmostEqual(self.app.progress, 0.5)
        self.assertTrue(any(entry.text for entry in self.app.log_entries))

    def test_failed_item_and_unfinished_rows(self) -> None:
        self.app.set_add_text("E:\\a")
        self.app.add_source()
        self.app.set_add_text("E:\\b")
        self.app.add_source()
        self.app._by_origin = {row.origin: row for row in self.app.rows}

        self.app.bridge.push(Event.item("x", "fail", "链接失效", source="E:\\a"))
        self.app.bridge.push(Event(EventType.DONE, {"ok": False, "summary": {"error": "全失败"}}))
        self.app.update(("__bridge__",))

        self.assertEqual(self.app.rows[0].status, "失败")
        self.assertEqual(self.app.rows[0].detail, "链接失效")
        self.assertEqual(self.app.rows[1].status, "未产出")
        self.assertFalse(self.app.running)

    # ---------------------------------------------------------------- 展开

    def test_plan_splits_one_source_into_rows(self) -> None:
        """频道链接展开成多行，每行是一个文件。"""
        parent = "https://t.me/mychannel"
        entries = [
            {"key": f"{parent}::tg:{cid}:0", "name": f"file-{cid}.jpg", "id": str(cid)}
            for cid in (11, 12, 13)
        ]
        self.app.bridge.push(Event.plan(parent, entries))
        self.app.update(("__bridge__",))

        self.assertEqual([row.origin for row in self.app.rows], [e["key"] for e in entries])
        self.assertEqual(
            [row.display for row in self.app.rows],
            ["file-11.jpg", "file-12.jpg", "file-13.jpg"],
        )
        self.assertNotIn(parent, self.app._by_origin, "总来源行应该被替换掉")
        self.assertIn(f"{parent}::tg:12:0", self.app._by_origin)
        self.assertEqual(self.app.selected.origin, f"{parent}::tg:11:0")
        self.assertEqual(self.app.rows[0].kind, "telegram")

    def test_plan_keeps_handwritten_profile(self) -> None:
        from app.ui.model import SourceRow

        parent = "https://t.me/mychannel"
        row = SourceRow(id=99, origin=parent, kind="telegram")
        row.coser = "手填Coser"
        row.coser_description = "手填简介"
        self.app.rows.append(row)
        self.app._reindex()

        self.app.bridge.push(
            Event.plan(parent, [{"key": f"{parent}::tg:7:0", "name": "file-7.jpg", "id": "7"}])
        )
        self.app.update(("__bridge__",))

        child = self.app.rows[0]
        self.assertEqual(child.coser, "手填Coser")
        self.assertEqual(child.coser_description, "手填简介")

    def test_meta_fills_parsed_fields_but_not_over_user_input(self) -> None:
        key = "https://t.me/mychannel::tg:7:0"
        self.app.bridge.push(
            Event.plan("https://t.me/mychannel", [{"key": key, "name": "file-7.jpg", "id": "7"}])
        )
        self.app.update(("__bridge__",))
        self.app.rows[0].work = "手填作品"

        self.app.bridge.push(
            Event.meta(key, "xxx", {"coser": "某某", "work": "解析出的作品", "character": "角色"})
        )
        self.app.update(("__bridge__",))

        row = self.app.rows[0]
        self.assertEqual(row.coser, "某某")
        self.assertEqual(row.work, "手填作品", "手填优先，不能被解析结果覆盖")
        self.assertEqual(row.character, "角色")

    def test_item_events_route_to_expanded_rows(self) -> None:
        parent = "https://t.me/mychannel"
        k1, k2 = f"{parent}::tg:1:0", f"{parent}::tg:2:0"
        self.app.bridge.push(
            Event.plan(parent, [{"key": k1, "name": "file-1.jpg", "id": "1"},
                                {"key": k2, "name": "file-2.jpg", "id": "2"}])
        )
        self.app.update(("__bridge__",))

        self.app.bridge.push(Event.item("file-1.jpg", "ok", "包.7z", source=k1))
        self.app.bridge.push(Event.item("file-2.jpg", "fail", "下载失败", source=k2))
        self.app.update(("__bridge__",))

        self.assertEqual(self.app.rows[0].status, "完成")
        self.assertEqual(self.app.rows[0].detail, "包.7z")
        self.assertEqual(self.app.rows[1].status, "失败")

    def test_empty_queue_does_not_start_without_source(self) -> None:
        """空队列不再自动启动（图站的 auto 占位机制已移除）。"""
        from app.core.process import CancelToken
        from app.ui import app as app_module

        started: list = []
        original = app_module.Pipeline
        app_module.Pipeline = lambda *a, **k: started.append(True)  # type: ignore[assignment]
        try:
            self.app.set_kind("Telegram 文件")
            self.app.start_job()
        finally:
            app_module.Pipeline = original  # type: ignore[assignment]
        self.assertEqual(started, [])
        self.assertFalse(self.app.running)

    def test_done_reason_reaches_status_bar(self) -> None:
        """失败原因必须显示在状态栏，而不是补一行假来源。"""
        self.app.running = True
        self.app.bridge.push(
            Event.done(False, {"reason": "没有下载到文件（检查 Telegram 链接 / 登录状态）"})
        )
        self.app.update(("__bridge__",))
        self.assertIn("登录状态", self.app.status_text)
        self.assertEqual(self.app.rows, [])

    # ---------------------------------------------------------------- 设置

    def test_save_settings_clamps_and_writes_object(self) -> None:
        import app.ui.app as app_module

        saved: list = []
        original = app_module.persist_settings
        app_module.persist_settings = saved.append  # type: ignore[assignment]
        try:
            self.app.set_form("zstd_level", "99")
            self.app.set_form("chunk_size_mb", "0")
            self.app.set_list("password_list", ["p1", "p2"])
            self.app.set_flag("avif_enabled", False)
            self.app.save_settings()
        finally:
            app_module.persist_settings = original  # type: ignore[assignment]

        self.assertEqual(self.app.settings.zstd_level, 22)
        self.assertEqual(self.app.settings.chunk_size_mb, 1)
        self.assertEqual(self.app.settings.password_list, ["p1", "p2"])
        self.assertFalse(self.app.settings.avif_enabled)
        self.assertEqual(len(saved), 1, "应该只落盘一次")
        self.assertIs(saved[0], self.app.settings)

    def test_sort_and_navigation(self) -> None:
        self.app.sort_rows("来源")
        self.assertFalse(self.app.sort_desc)
        self.app.sort_rows("来源")
        self.assertTrue(self.app.sort_desc)

        self.app.on_key("ctrl-4")
        self.assertEqual(self.app.page, "logs")
        self.app.on_key("ctrl-1")
        self.assertEqual(self.app.page, "collect")

    def test_toggle_flags(self) -> None:
        before = self.app.show_inspector
        self.app.toggle_inspector()
        self.assertNotEqual(self.app.show_inspector, before)

        was_open = self.app.profile_open
        self.app.toggle_profile()
        self.assertNotEqual(self.app.profile_open, was_open)


if __name__ == "__main__":
    unittest.main()
