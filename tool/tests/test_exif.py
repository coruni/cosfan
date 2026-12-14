"""EXIF 处理单元测试：字节级手术不能伤到像素。"""

from __future__ import annotations

import struct
import tempfile
import unittest
from pathlib import Path

from app.pipeline import exif


def _jpeg(exif_payload: bytes = b"", *, icc: bool = False) -> bytes:
    """拼一个结构完整的最小 JPEG：SOI + APP0 + [APP1] + [APP2] + SOS + 数据 + EOI。"""
    app0 = b"\xff\xe0" + struct.pack(">H", 16) + b"JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00"
    out = bytearray(b"\xff\xd8")
    out += app0
    if exif_payload:
        segment = b"Exif\x00\x00" + exif_payload
        out += b"\xff\xe1" + struct.pack(">H", len(segment) + 2) + segment
    if icc:
        segment = b"ICC_PROFILE\x00\x01\x01" + b"\x00" * 8
        out += b"\xff\xe2" + struct.pack(">H", len(segment) + 2) + segment
    out += b"\xff\xda" + struct.pack(">H", 4) + b"\x00\x00"
    out += b"SCAN-DATA-0123456789"
    out += b"\xff\xd9"
    return bytes(out)


def _png(chunks: list[tuple[bytes, bytes]]) -> bytes:
    out = bytearray(b"\x89PNG\r\n\x1a\n")
    for ctype, payload in chunks:
        out += struct.pack(">I", len(payload)) + ctype + payload
        out += struct.pack(">I", 0)  # 校验和只需要占位：清理逻辑不看它
    return bytes(out)


def _webp(chunks: list[tuple[bytes, bytes]]) -> bytes:
    body = bytearray(b"WEBP")
    for fourcc, payload in chunks:
        body += fourcc + struct.pack("<I", len(payload)) + payload
        if len(payload) % 2:
            body += b"\x00"
    return b"RIFF" + struct.pack("<I", len(body)) + bytes(body)


class JpegRewriteTest(unittest.TestCase):
    def test_strip_drops_exif_and_keeps_scan_data(self) -> None:
        source = _jpeg(b"\x49\x49\x2a\x00ORIENTATION")
        out = exif._rewrite_jpeg(source, drop_all=True, replace_exif=None)
        self.assertIsNotNone(out)
        assert out is not None
        self.assertNotIn(b"Exif\x00\x00", out)
        self.assertNotIn(b"ORIENTATION", out)
        # 熵编码数据一个字节都不能少
        self.assertIn(b"SCAN-DATA-0123456789", out)
        self.assertTrue(out.startswith(b"\xff\xd8"))
        self.assertTrue(out.endswith(b"\xff\xd9"))
        # APP0(JFIF) 要留着，否则某些老解码器会挑食
        self.assertIn(b"JFIF\x00", out)

    def test_strip_keeps_icc_profile(self) -> None:
        source = _jpeg(b"\x49\x49\x2a\x00EXIF", icc=True)
        out = exif._rewrite_jpeg(source, drop_all=True, replace_exif=None)
        assert out is not None
        self.assertNotIn(b"EXIF", out)
        self.assertIn(b"ICC_PROFILE", out)

    def test_gps_mode_only_replaces_exif_segment(self) -> None:
        source = _jpeg(b"\x49\x49\x2a\x00EXIF")
        replacement = b"\x49\x49\x2a\x00NOGPS"
        out = exif._rewrite_jpeg(source, drop_all=False, replace_exif=replacement)
        assert out is not None
        self.assertIn(b"NOGPS", out)
        self.assertNotIn(b"\x49\x49\x2a\x00EXIF", out)
        self.assertIn(b"SCAN-DATA-0123456789", out)

    def test_clean_file_reports_noop_without_metadata(self) -> None:
        source = _jpeg(b"")
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "clean.jpg"
            path.write_bytes(source)
            self.assertEqual(exif.clean_file(path, mode="strip"), "noop")
            self.assertEqual(path.read_bytes(), source)

    def test_clean_file_writes_stripped_file_and_keeps_mtime(self) -> None:
        source = _jpeg(b"\x49\x49\x2a\x00EXIF")
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "a.jpg"
            path.write_bytes(source)
            before = path.stat().st_mtime
            self.assertEqual(exif.clean_file(path, mode="strip"), "cleaned")
            self.assertNotIn(b"EXIF", path.read_bytes())
            self.assertAlmostEqual(path.stat().st_mtime, before, places=2)


class ContainerRewriteTest(unittest.TestCase):
    def test_png_strip_removes_exif_and_text(self) -> None:
        source = _png(
            [
                (b"IHDR", b"\x00" * 13),
                (b"eXIf", b"II*\x00GPS"),
                (b"tEXt", b"Software\x00Photoshop"),
                (b"IDAT", b"pixeldata"),
                (b"IEND", b""),
            ]
        )
        out = exif._rewrite_png(source, drop_all=True)
        assert out is not None
        self.assertNotIn(b"eXIf", out)
        self.assertNotIn(b"Photoshop", out)
        self.assertIn(b"pixeldata", out)
        self.assertTrue(out.endswith(b"IEND" + struct.pack(">I", 0)))

    def test_png_gps_mode_keeps_text(self) -> None:
        source = _png(
            [(b"IHDR", b"\x00" * 13), (b"eXIf", b"II*\x00"), (b"tEXt", b"Author\x00me"), (b"IDAT", b"p")]
        )
        out = exif._rewrite_png(source, drop_all=False)
        assert out is not None
        self.assertNotIn(b"eXIf", out)
        self.assertIn(b"Author", out)

    def test_webp_strip_removes_exif_and_fixes_riff_size(self) -> None:
        source = _webp([(b"VP8 ", b"lossydata"), (b"EXIF", b"II*\x00gps"), (b"XMP ", b"<xmp/>")])
        out = exif._rewrite_webp(source, drop_all=True)
        assert out is not None
        self.assertNotIn(b"EXIF", out)
        self.assertNotIn(b"<xmp/>", out)
        self.assertIn(b"lossydata", out)
        size = struct.unpack("<I", out[4:8])[0]
        self.assertEqual(size, len(out) - 8)


class OrientationTest(unittest.TestCase):
    def test_filter_mapping(self) -> None:
        self.assertEqual(exif.transpose_filter(1), "")
        self.assertEqual(exif.transpose_filter(6), "transpose=1")
        self.assertEqual(exif.transpose_filter(8), "transpose=2")
        self.assertEqual(exif.transpose_filter(3), "hflip,vflip")
        self.assertEqual(exif.transpose_filter(99), "")

    def test_report_summary_mentions_cleaning_and_camera(self) -> None:
        report = exif.ExifReport(mode="strip", scanned=3, cleaned=2, gps=1)
        report.cameras["Canon EOS R5"] += 2
        report.taken.extend(["2024:05:01 10:00:00", "2024:06:02 11:00:00"])
        text = report.summary()
        self.assertIn("检查 3 张", text)
        self.assertIn("清理 2 张", text)
        self.assertIn("Canon EOS R5", text)
        self.assertIn("2024-05-01", text)

    def test_keep_mode_reports_without_touching_files(self) -> None:
        source = _jpeg(b"\x49\x49\x2a\x00EXIF")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "set"
            root.mkdir()
            path = root / "a.jpg"
            path.write_bytes(source)
            report = exif.process_tree(root, mode="keep")
            self.assertEqual(report.scanned, 1)
            self.assertEqual(report.cleaned, 0)
            self.assertEqual(path.read_bytes(), source)


class PipelineStageTest(unittest.TestCase):
    """第 7 阶段必须真的改到文件，并发出阶段事件。"""

    def test_exif_stage_cleans_content_root(self) -> None:
        from app.core.config import AppSettings
        from app.core.events import EventBus, EventType
        from app.pipeline.runner import STAGES, Pipeline

        self.assertIn("exif", [key for key, _ in STAGES])
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / "a.jpg"
            target.write_bytes(_jpeg(b"\x49\x49\x2a\x00EXIF"))

            settings = AppSettings()
            settings.exif_mode = "strip"
            bus = EventBus()
            seen: list[tuple[str, dict]] = []
            bus.subscribe(lambda event: seen.append((event.type.value, event.payload or {})))

            Pipeline(settings, bus)._exif_stage(root)

            self.assertNotIn(b"EXIF", target.read_bytes())
            stages = [payload.get("stage") for kind, payload in seen if kind == "stage_end"]
            self.assertIn("exif", stages)

    def test_exif_stage_skips_in_keep_mode(self) -> None:
        from app.core.config import AppSettings
        from app.pipeline.runner import Pipeline

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / "a.jpg"
            target.write_bytes(_jpeg(b"\x49\x49\x2a\x00EXIF"))
            settings = AppSettings()
            settings.exif_mode = "keep"
            Pipeline(settings)._exif_stage(root)
            self.assertIn(b"EXIF", target.read_bytes())


if __name__ == "__main__":
    unittest.main()
