"""GalleryEpic 纯解析函数测试：不联网。"""

from __future__ import annotations

import json
import unittest

from app.pipeline.galleryepic import (
    DEFAULT_BASE,
    GalleryEpicError,
    build_display_name,
    extract_cosplay,
    extract_cosplay_ids,
    extract_link,
    import_links_text,
    is_galleryepic_url,
    item_meta,
    max_page_of,
    names_of,
    parse_flight,
    parse_source,
)


def push(chunk: str) -> str:
    """模拟 Next.js 的 flight 数据脚本。"""
    return f"self.__next_f.push([1,{json.dumps(chunk, ensure_ascii=False)}])"


def cosplay(**overrides):
    data = {
        "id": 42,
        "cover": "cover-uuid",
        "photo": 12,
        "size": 120,
        "charactersAndCosers": [
            {
                "coser": {"name": "焖焖碳", "nameEnglish": "Menmentan"},
                "character": {
                    "character": "斯库拉",
                    "characterEnglish": "Scylla",
                    "parody": {"parody": "碧蓝航线", "parodyEnglish": "Azur Lane"},
                },
            }
        ],
        "images": [f"img-{index}" for index in range(12)],
    }
    data.update(overrides)
    return data


class ParseSourceTest(unittest.TestCase):
    def test_bare_id(self) -> None:
        ref = parse_source("11123")
        self.assertEqual(ref.kind, "detail")
        self.assertEqual(ref.cosplay_id, 11123)

    def test_detail_url_with_locale_and_nav_host(self) -> None:
        ref = parse_source("https://galleryepic.com/zh/cosplay/11123")
        self.assertEqual((ref.kind, ref.cosplay_id, ref.locale), ("detail", 11123, "zh"))
        self.assertEqual(ref.base_url, DEFAULT_BASE)

    def test_download_url(self) -> None:
        ref = parse_source("https://galleryepic.xyz/en/download/cosplay/7")
        self.assertEqual((ref.kind, ref.cosplay_id, ref.locale), ("detail", 7, "en"))

    def test_coser_page(self) -> None:
        ref = parse_source("https://galleryepic.uk/en/coser/20/3")
        self.assertEqual(ref.kind, "coser")
        self.assertEqual((ref.coser_id, ref.page), (20, 3))
        self.assertTrue(ref.list_url.endswith("/en/coser/20/3"))

    def test_list_page_and_root_path(self) -> None:
        ref = parse_source("/en/cosplays/345")
        self.assertEqual(ref.kind, "list")
        self.assertEqual(ref.page, 345)

    def test_invalid_host(self) -> None:
        with self.assertRaises(GalleryEpicError):
            parse_source("https://example.com/en/cosplay/1")

    def test_unrecognized_path(self) -> None:
        with self.assertRaises(GalleryEpicError):
            parse_source("https://galleryepic.xyz/en/about")


class FlightTest(unittest.TestCase):
    def test_parse_multiple_chunks_and_bad_chunk(self) -> None:
        broken = 'self.__next_f.push([1,"broken'
        html = "<script>" + push('0:{"P":null}\n') + broken + push('1:{"ok":true}\n') + "</script>"
        text = parse_flight(html)
        self.assertIn('0:{"P":null}', text)
        self.assertIn('1:{"ok":true}', text)

    def test_extract_prefers_expected_id(self) -> None:
        wrong = cosplay(id=1)
        right = cosplay(id=42)
        text = '0:{"P":null}\n' + json.dumps(wrong, ensure_ascii=False) + json.dumps(
            right, ensure_ascii=False
        )
        obj = extract_cosplay(push(text), expected_id=42)
        self.assertEqual(obj["id"], 42)

    def test_extract_raises_on_unknown_structure(self) -> None:
        with self.assertRaises(GalleryEpicError):
            extract_cosplay(push('0:{"P":null}'))

    def test_extract_ids_ignores_plural_route(self) -> None:
        html = (
            '<a href="/en/cosplay/2">x</a>'
            '<a href="/cosplay/1">y</a>'
            '<a href="/en/cosplays/3">z</a>'
            '<a href="/zh/cosplay/2">dup</a>'
        )
        self.assertEqual(extract_cosplay_ids(html), [2, 1])

    def test_max_page(self) -> None:
        html = 'href="/en/cosplays/1" href="/en/cosplays/345"'
        self.assertEqual(max_page_of(html, r"/cosplays/(\d+)", 1), 345)
        self.assertEqual(max_page_of("", r"/cosplays/(\d+)", 7), 7)


class NamingTest(unittest.TestCase):
    def test_names_chinese_first(self) -> None:
        self.assertEqual(names_of(cosplay()), ("焖焖碳", "碧蓝航线", "斯库拉"))

    def test_names_english_fallback(self) -> None:
        data = cosplay(
            charactersAndCosers=[
                {
                    "coser": {"nameEnglish": "Menmentan"},
                    "character": {
                        "characterEnglish": "Scylla",
                        "parody": {"parodyEnglish": "Azur Lane"},
                    },
                }
            ]
        )
        self.assertEqual(names_of(data), ("Menmentan", "Azur Lane", "Scylla"))

    def test_display_name_shape(self) -> None:
        self.assertEqual(build_display_name(cosplay()), "[焖焖碳] 碧蓝航线 - 斯库拉 [12P]")

    def test_display_name_sanitizes_illegal_chars(self) -> None:
        data = cosplay(
            charactersAndCosers=[
                {
                    "coser": {"name": "a/b:c"},
                    "character": {
                        "character": "x*?",
                        "parody": {"parody": "w<d>"},
                    },
                }
            ]
        )
        name = build_display_name(data)
        self.assertNotIn("/", name)
        self.assertNotIn(":", name)

    def test_display_name_falls_back_to_photo_count(self) -> None:
        data = cosplay(photo=0, images=["a", "b", "c"])
        self.assertTrue(build_display_name(data).endswith("[3P]"))

    def test_item_meta_has_names_and_ids(self) -> None:
        meta = item_meta(
            cosplay(),
            detail_url="https://galleryepic.xyz/zh/cosplay/42",
            download_url="https://galleryepic.xyz/zh/download/cosplay/42",
        )
        self.assertEqual(meta["coser"], "焖焖碳")
        self.assertEqual(meta["work"], "碧蓝航线")
        self.assertEqual(meta["character"], "斯库拉")
        self.assertEqual(meta["gallery_id"], "42")
        self.assertEqual(meta["photo"], "12")


class ExtractLinkTest(unittest.TestCase):
    def test_plain_url(self) -> None:
        self.assertEqual(
            extract_link("https://www.terabox.com/s/1abcDEF"),
            "https://www.terabox.com/s/1abcDEF",
        )

    def test_share_text_with_pwd(self) -> None:
        text = "TeraBox：https://www.terabox.com/s/1abcDEF，提取码: 9k2p"
        self.assertEqual(
            extract_link(text), "https://www.terabox.com/s/1abcDEF?pwd=9k2p"
        )

    def test_existing_pwd_not_duplicated(self) -> None:
        text = "https://www.terabox.com/s/1abcDEF?pwd=12ab 提取码 99zz"
        self.assertEqual(extract_link(text), "https://www.terabox.com/s/1abcDEF?pwd=12ab")

    def test_bare_domain(self) -> None:
        self.assertEqual(
            extract_link("terabox.com/s/1xyz"), "https://terabox.com/s/1xyz"
        )

    def test_pikpak_url(self) -> None:
        self.assertEqual(
            extract_link("链接 https://mypikpak.com/s/xyz。"),
            "https://mypikpak.com/s/xyz",
        )

    def test_invalid_text(self) -> None:
        self.assertEqual(extract_link("没有链接 1234"), "")
        self.assertEqual(extract_link(""), "")

    def test_galleryepic_url_detection(self) -> None:
        self.assertTrue(
            is_galleryepic_url("https://galleryepic.xyz/zh/download/cosplay/1")
        )
        self.assertFalse(is_galleryepic_url("https://www.terabox.com/s/1abc"))
        self.assertFalse(is_galleryepic_url(""))

    def test_import_links_text(self) -> None:
        text = "\n".join(
            [
                "# comment",
                "11123 https://www.terabox.com/s/1aaa",
                "11124,https://mypikpak.com/s/bbb",
                "11125 TeraBox：https://www.terabox.com/s/1ccc 提取码: 12ab",
                "bad line",
                "abc https://www.terabox.com/s/1ddd",
            ]
        )
        mapping = import_links_text(text)
        self.assertEqual(
            mapping,
            {
                11123: "https://www.terabox.com/s/1aaa",
                11124: "https://mypikpak.com/s/bbb",
                11125: "https://www.terabox.com/s/1ccc?pwd=12ab",
            },
        )


if __name__ == "__main__":
    unittest.main()
