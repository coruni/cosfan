"""站点资料合并：手填优先、源站补缺。"""

from __future__ import annotations

import unittest

from app.core.config import SourceMeta, merge_source_meta


class MergeSourceMetaTest(unittest.TestCase):
    def test_none_when_both_empty(self) -> None:
        self.assertIsNone(merge_source_meta(None, {}))
        self.assertIsNone(merge_source_meta(SourceMeta(), {"coser": " "}))

    def test_derived_fills_when_manual_missing(self) -> None:
        merged = merge_source_meta(
            None, {"coser": "焖焖碳", "work": "碧蓝航线", "character": "斯库拉"}
        )
        assert merged is not None
        self.assertEqual(
            (merged.coser, merged.work, merged.character),
            ("焖焖碳", "碧蓝航线", "斯库拉"),
        )

    def test_manual_wins_field_by_field(self) -> None:
        manual = SourceMeta(coser="手填", character="手填角色")
        merged = merge_source_meta(
            manual, {"coser": "源站", "work": "源站作品", "character": "源站角色"}
        )
        assert merged is not None
        self.assertEqual(merged.coser, "手填")
        self.assertEqual(merged.work, "源站作品")
        self.assertEqual(merged.character, "手填角色")

    def test_profile_fields_only_from_manual(self) -> None:
        manual = SourceMeta(
            coser="x",
            coser_avatar="https://a/1",
            coser_description="简介",
        )
        merged = merge_source_meta(
            manual,
            {
                "coser": "y",
                "coser_avatar": "https://evil/2",
                "coser_description": "源站简介",
            },
        )
        assert merged is not None
        self.assertEqual(merged.coser_avatar, "https://a/1")
        self.assertEqual(merged.coser_description, "简介")


if __name__ == "__main__":
    unittest.main()
