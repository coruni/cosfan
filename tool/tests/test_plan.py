"""展开预告：一行来源 → 多套作品。

用户切到图站、什么都不填时，表格里只会有「图站最新列表（自动）」一行；
如果就这样跑完整条流水线，用户永远不知道到底采了几条、发布了几条。
采集器在展开完成后先把清单交出来（PLAN 事件），界面据此一行一套。
"""

from __future__ import annotations

import unittest

from app.core.config import AppSettings, JobSpec, SourceMeta
from app.core.events import EventType, EventBus
from app.pipeline.collector import CollectedItem
from app.pipeline.runner import Pipeline


class PlanEventTest(unittest.TestCase):
    def setUp(self) -> None:
        self.events = []
        bus = EventBus()
        bus.subscribe(self.events.append)
        self.pipeline = Pipeline(AppSettings(), bus)

    def _plan(self) -> list[str]:
        self.pipeline._on_plan(
            "auto",
            [
                {"key": "auto::11", "name": "作品 #11", "id": "11"},
                {"key": "auto::12", "name": "作品 #12", "id": "12"},
                {"key": "auto::13", "name": "作品 #13", "id": "13"},
            ],
        )
        return [event.type.value for event in self.events]

    def test_plan_event_carries_every_entry(self) -> None:
        self.assertEqual(self._plan(), ["plan"])
        event = self.events[0]
        self.assertEqual(event.payload["parent"], "auto")
        self.assertEqual(len(event.payload["entries"]), 3)
        self.assertEqual(event.payload["entries"][1]["key"], "auto::12")

    def test_missing_entries_are_marked_failed(self) -> None:
        """清单里列了、采集却没产出：那一条必须自己标失败。"""
        self._plan()
        # 只有 11 采到了，12 / 13 在采集阶段就失败了
        items = [CollectedItem(name="某套", origin="auto", row_key="auto::11")]
        self.pipeline._report_missing_sources(["auto"], items)

        failed = [
            event.source for event in self.events if event.type is EventType.ITEM
        ]
        self.assertEqual(failed, ["auto::12", "auto::13"])

    def test_expanded_parent_is_not_reported_as_a_whole(self) -> None:
        """展开后的总来源行已不存在，不能再按整行报「采集未产出」。"""
        self._plan()
        self.pipeline._report_missing_sources(["auto"], [])
        sources = [event.source for event in self.events if event.type is EventType.ITEM]
        self.assertNotIn("auto", sources)
        self.assertEqual(sources, ["auto::11", "auto::12", "auto::13"])

    def test_empty_plan_is_ignored(self) -> None:
        self.pipeline._on_plan("auto", [])
        self.assertEqual(self.events, [])

    def test_plan_resets_between_runs(self) -> None:
        self._plan()
        self.pipeline._planned = []
        self.pipeline._expanded = set()
        self.events.clear()
        self.assertEqual(self._plan(), ["plan"])


class LiveOverrideTest(unittest.TestCase):
    """展开后的行只在运行时存在，手填资料必须能现查到。"""

    def test_row_key_wins_over_origin(self) -> None:
        spec = JobSpec(
            overrides={"auto": SourceMeta(coser="整行填的")},
            override_of=lambda key: SourceMeta(coser="单行填的") if key == "auto::11" else None,
        )
        self.assertEqual(spec.meta_for("auto::11", "auto").coser, "单行填的")

    def test_blank_row_falls_back_to_origin(self) -> None:
        spec = JobSpec(
            overrides={"auto": SourceMeta(coser="整行填的")},
            override_of=lambda key: None,
        )
        self.assertEqual(spec.meta_for("auto::11", "auto").coser, "整行填的")

    def test_lookup_error_does_not_break_pipeline(self) -> None:
        def boom(key: str) -> SourceMeta | None:
            raise RuntimeError("表格正在重建")

        spec = JobSpec(overrides={"auto": SourceMeta(coser="兜底")}, override_of=boom)
        self.assertEqual(spec.meta_for("auto::11", "auto").coser, "兜底")


if __name__ == "__main__":
    unittest.main()
