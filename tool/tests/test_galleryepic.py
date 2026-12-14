"""图站采集：留空自动来源、倒序排列。

发布是「后写生效」，站点列表按 createdAt 倒序展示，所以采集顺序必须是
旧→新：最新的一套最后写进站点，才不会被先发布的旧作品盖住。
"""

from __future__ import annotations

import unittest

from app.pipeline import galleryepic as ge


def _page(ids: list[int], last_page: int) -> str:
    body = "".join(f'<a href="/zh/cosplay/{value}">{value}</a>' for value in ids)
    pager = "".join(f'<a href="/zh/cosplays/{i}">{i}</a>' for i in range(1, last_page + 1))
    return f"<html><body>{body}{pager}</body></html>"


class _StubSource(ge.GalleryEpicSource):
    """把网络请求换成固定页面。"""

    def __init__(self, pages: dict[int, str]) -> None:
        super().__init__()
        self.pages = pages
        self.urls: list[str] = []

    def _get(self, session, url, *, cancel=None, retries=2):  # noqa: ANN001
        self.urls.append(url)
        return self.pages[int(url.rstrip("/").rsplit("/", 1)[-1])]


class ParseSourceTest(unittest.TestCase):
    def test_blank_and_auto_mean_latest_list(self) -> None:
        for text in ("", "   ", "auto", "latest", "最新"):
            ref = ge.parse_source(text, base_url="https://x.test")
            self.assertEqual(ref.kind, "list", text)
            self.assertTrue(ref.latest, text)
            self.assertEqual(ref.page, 1)

    def test_numeric_id_still_detail(self) -> None:
        ref = ge.parse_source("12345")
        self.assertEqual(ref.kind, "detail")
        self.assertEqual(ref.cosplay_id, 12345)
        self.assertFalse(ref.latest)

    def test_list_url_parsed(self) -> None:
        ref = ge.parse_source("https://galleryepic.xyz/zh/cosplays/3", base_url="https://x.test")
        self.assertEqual(ref.kind, "list")
        self.assertEqual(ref.page, 3)

    def test_foreign_host_rejected(self) -> None:
        with self.assertRaises(ge.GalleryEpicError):
            ge.parse_source("https://example.com/cosplay/1")


class ExpandOrderTest(unittest.TestCase):
    """第 1 页是最新的；limits 截掉的必须是更早的作品。"""

    def setUp(self) -> None:
        self.pages = {
            1: _page([13, 12, 11], 3),
            2: _page([10, 9, 8], 3),
            3: _page([7, 6, 5], 3),
        }

    def _expand(
        self, *, order: str, max_pages: int = 0, max_items: int = 0
    ) -> list[int]:
        source = _StubSource(self.pages)
        return source._expand(
            ge.parse_source("auto"),
            session=object(),  # 桩里不会用到
            cancel=None,
            on_log=None,
            max_pages=max_pages,
            max_items=max_items,
            order=order,
        )

    def test_forward_keeps_site_order(self) -> None:
        self.assertEqual(self._expand(order="forward"), [13, 12, 11, 10, 9, 8, 7, 6, 5])

    def test_reverse_is_old_to_new(self) -> None:
        self.assertEqual(self._expand(order="reverse"), [5, 6, 7, 8, 9, 10, 11, 12, 13])

    def test_item_cap_keeps_newest_then_reverses(self) -> None:
        # 上限 4 套：留下的是最新的 13..10，倒序后 10,11,12,13
        self.assertEqual(self._expand(order="reverse", max_items=4), [10, 11, 12, 13])

    def test_page_cap_limits_lookahead(self) -> None:
        self.assertEqual(
            self._expand(order="forward", max_pages=2), [13, 12, 11, 10, 9, 8]
        )

    def test_detail_source_single_item(self) -> None:
        source = _StubSource(self.pages)
        ids = source._expand(
            ge.parse_source("777"),
            session=object(),
            cancel=None,
            on_log=None,
            max_pages=0,
            max_items=0,
            order="reverse",
        )
        self.assertEqual(ids, [777])
        self.assertEqual(source.urls, [])


class FromLastPageTest(unittest.TestCase):
    """oldest：先探末页，从最旧的一页往前翻，页内也倒着取。"""

    def setUp(self) -> None:
        self.pages = {
            1: _page([13, 12, 11], 3),
            2: _page([10, 9, 8], 3),
            3: _page([7, 6, 5], 3),
        }

    def _expand(self, *, max_pages: int = 0, max_items: int = 0) -> list[int]:
        source = _StubSource(self.pages)
        self.source = source
        return source._expand(
            ge.parse_source("auto"),
            session=object(),
            cancel=None,
            on_log=None,
            max_pages=max_pages,
            max_items=max_items,
            order="oldest",
        )

    def test_starts_from_last_page_oldest_first(self) -> None:
        # 第 3 页是最旧的一页：7,6,5 反着取成 5,6,7，再往新走
        self.assertEqual(self._expand(), [5, 6, 7, 8, 9, 10, 11, 12, 13])

    def test_probes_first_page_then_jumps_to_last(self) -> None:
        self._expand()
        # 第一个请求用于探末页，之后从第 3 页开始
        self.assertTrue(self.source.urls[0].endswith("/cosplays/1"))
        self.assertTrue(self.source.urls[1].endswith("/cosplays/3"))

    def test_item_cap_keeps_oldest(self) -> None:
        # 与 reverse 相反：上限 4 套留下的是最老的 5..8
        self.assertEqual(self._expand(max_items=4), [5, 6, 7, 8])

    def test_page_cap_limits_pages_from_the_end(self) -> None:
        self.assertEqual(self._expand(max_pages=2), [5, 6, 7, 8, 9, 10])

    def test_single_page_does_not_repeat_request(self) -> None:
        source = _StubSource({1: _page([3, 2, 1], 1)})
        ids = source._expand(
            ge.parse_source("auto"),
            session=object(),
            cancel=None,
            on_log=None,
            max_pages=0,
            max_items=0,
            order="oldest",
        )
        self.assertEqual(ids, [1, 2, 3])
        self.assertEqual(len(source.urls), 1)


if __name__ == "__main__":
    unittest.main()
