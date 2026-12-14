"""TeraBox 纯解析函数测试：不联网。"""

from __future__ import annotations

import unittest

from app.netdisk.terabox import (
    _errno_error,
    _filename_from_disposition,
    extract_dlink,
    is_pikpak,
    normalize_entries,
    parse_share_ref,
    safe_relative_path,
)


class ShareRefTest(unittest.TestCase):
    def test_standard_share_link(self) -> None:
        ref = parse_share_ref("https://www.terabox.com/s/1abcDEF?pwd=12ab")
        self.assertEqual(ref.surl, "1abcDEF")
        self.assertEqual(ref.pwd, "12ab")
        self.assertEqual(ref.candidates, ("1abcDEF", "abcDEF"))
        self.assertFalse(ref.direct)

    def test_sharing_link_query(self) -> None:
        ref = parse_share_ref("https://terabox.com/sharing/link?surl=xyz789")
        self.assertEqual(ref.surl, "xyz789")
        self.assertIn("xyz789", ref.candidates)

    def test_mirror_domain(self) -> None:
        ref = parse_share_ref("https://1024tera.com/s/1hello")
        self.assertEqual(ref.api_base, "https://www.1024tera.com")

    def test_password_in_text(self) -> None:
        ref = parse_share_ref("https://terabox.com/s/1abc 提取码: 9k2p")
        self.assertEqual(ref.pwd, "9k2p")

    def test_direct_link(self) -> None:
        ref = parse_share_ref("https://d.terabox.com/file/direct.zip")
        self.assertTrue(ref.direct)

    def test_pikpak(self) -> None:
        self.assertTrue(is_pikpak("https://mypikpak.com/s/abc"))
        self.assertFalse(is_pikpak("https://www.terabox.com/s/1abc"))


class EntryTest(unittest.TestCase):
    def test_normalize_list(self) -> None:
        entries = normalize_entries(
            {
                "list": [
                    {
                        "server_filename": "a &amp; b.zip",
                        "path": "/a &amp; b.zip",
                        "size": "1024",
                        "isdir": "0",
                        "fs_id": 9,
                        "dlink": "https://d.terabox.com/x",
                    },
                    {"server_filename": "folder", "isdir": 1},
                ]
            }
        )
        self.assertEqual(len(entries), 2)
        self.assertEqual(entries[0]["name"], "a & b.zip")
        self.assertEqual(entries[0]["size"], 1024)
        self.assertFalse(entries[0]["is_dir"])
        self.assertTrue(entries[1]["is_dir"])

    def test_normalize_nested_data(self) -> None:
        entries = normalize_entries({"data": {"list": [{"filename": "x"}]}})
        self.assertEqual(entries[0]["name"], "x")

    def test_extract_dlink_shapes(self) -> None:
        self.assertEqual(extract_dlink("https://x/1"), "https://x/1")
        self.assertEqual(extract_dlink({"dlink": "https://x/2"}), "https://x/2")
        self.assertEqual(
            extract_dlink({"dlink": [{"dlink": "https://x/3"}]}), "https://x/3"
        )
        self.assertEqual(extract_dlink({"data": [{"url": "nope"}]}), "")

    def test_safe_relative_path(self) -> None:
        # Path 在 Windows 上用反斜杠，比较时统一分隔符
        self.assertEqual(
            str(safe_relative_path("/a/../b:c.jpg")).replace("\\", "/"), "a/b_c.jpg"
        )
        with self.assertRaises(Exception):
            safe_relative_path("../")

    def test_filename_from_disposition(self) -> None:
        self.assertEqual(
            _filename_from_disposition("attachment; filename*=UTF-8''%E4%B8%AD.zip"),
            "中.zip",
        )
        self.assertEqual(
            _filename_from_disposition('attachment; filename="a.zip"'), "a.zip"
        )

    def test_errno_error(self) -> None:
        self.assertIn("errno=-6", _errno_error({"errno": -6}))
        self.assertEqual(_errno_error({"errno": 0}), "")


if __name__ == "__main__":
    unittest.main()
