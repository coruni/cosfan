import sqlite3
import tempfile
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from tool import pack_tool
from tool.archive_volumes import discover_volumes, input_key
from tool.tg_download import Downloads, TransferPolicy


class ArchiveGroupTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.ready = []
        self.batch = Downloads(None, TransferPolicy(self.db, lambda _: None),
                               self.ready.append, None, True)

    def register(self, number, name=None):
        name = name or f"作品{number:02}.zip"
        msg = SimpleNamespace(id=number, file=SimpleNamespace(name=name, ext=Path(name).suffix))
        return self.batch.register(1, self.root, msg)[1]

    def finish(self, number, path):
        with zipfile.ZipFile(path, "w") as archive:
            archive.writestr("same.txt", str(number))
        self.db.execute("UPDATE downloads SET complete=1 WHERE message=?", (number,))
        self.batch.active.discard((1, number))
        self.batch.downloaded(path, input_key(path))

    def test_standalone_archives_go_straight_to_packing(self):
        states = []
        self.batch.task_callback = lambda path, status: states.append(status)
        paths = [self.register(1, '矢量鱼 - 碧蓝航线 爱宕赛车服 [114P-882MB].zip'),
                 self.register(2, '另一套 [68P-404MB].RAR')]
        for n, path in enumerate(paths, 1):
            self.finish(n, path)
            self.assertEqual(self.ready, list(map(str, paths[:n])))
        self.assertNotIn('等待同组文件', states)
        self.assertFalse(self.batch.groups)
        self.batch.flush()
        self.assertEqual(self.ready, list(map(str, paths)))

    def test_legacy_primary_waits_for_registered_sibling(self):
        for n, (primary, secondary) in enumerate([('set.zip', 'set.z01'), ('set.rar', 'set.r00')]):
            first = self.register(2*n, primary)
            other = self.register(2*n+1, secondary)
            self.finish(2*n, first)
            self.batch.flush()
            self.assertEqual(len(self.ready), n)
            self.finish(2*n+1, other)
            self.batch.flush()
            self.assertEqual(self.ready[n], str(first))

    def test_wait_for_registered_and_missing_parts_then_emit_once(self):
        one = self.register(1)
        self.finish(1, one)
        self.batch.flush()
        self.assertFalse(self.ready)
        three = self.register(3)
        self.finish(3, three)
        self.batch.flush()
        self.assertFalse(self.ready)
        two = self.register(2)
        self.batch.flush()
        self.assertFalse(self.ready)
        self.finish(2, two)
        self.batch.flush()
        self.batch.groups[input_key(three)] = (three, 0)
        self.batch.flush()
        self.assertEqual(self.ready, [str(one)])
        self.assertEqual(self.db.execute("SELECT sum(queued) FROM downloads").fetchone()[0], 3)

    def test_registered_last_part_blocks_contiguous_prefix(self):
        paths = [self.register(i) for i in (1, 2, 3)]
        self.finish(2, paths[1])
        self.finish(1, paths[0])
        self.batch.flush()
        self.assertFalse(self.ready)
        self.finish(3, paths[2])
        self.batch.flush()
        self.assertEqual(self.ready, [str(paths[0])])

    def test_formats(self):
        for template, independent in [('Set {}.zip', True), ('Set（{}）.rar', True),
                                      ('Set_{}.7z', True), ('Set.part{}.rar', False),
                                      ('Set.7z.{}', False), ('Set.zip.0{}', False),
                                      ('{}.zip', True)]:
            with self.subTest(template=template), tempfile.TemporaryDirectory() as folder:
                files = [Path(folder) / template.format(n) for n in ('01', '02', '03')]
                for path in files:
                    path.touch()
                group = discover_volumes(files[-1])
                self.assertEqual(group.files, tuple(files))
                self.assertEqual(group.independent, independent)
                self.assertEqual(group.name, 'Set' if template.startswith('Set') else Path(folder).name)
        single = self.root / 'Set 2024.zip'
        single.touch()
        self.assertIsNone(discover_volumes(single))

    def test_extract_together_and_send_one_title(self):
        sevenzip = pack_tool.find_sevenzip()
        if not sevenzip:
            self.skipTest('7-Zip unavailable')
        for n in (3, 1, 2):
            self.finish(n, self.register(n))
        self.batch.flush()
        drive = SimpleNamespace(send=Mock(return_value="ok"))

        def inspect_workspace(folder, password, binary, output, log):
            self.assertEqual(sorted(p.read_text() for p in folder.iterdir()), ['1', '2', '3'])
            output.touch()

        with patch.object(pack_tool, 'config_path', return_value=self.root / 'settings.json'), \
                patch.object(pack_tool, 'pack_two_layers', side_effect=inspect_workspace):
            for path in self.ready:
                pack_tool.process_one(path, '', '', None, sevenzip, False, False,
                                      lambda _: None, drive=drive, upload_progress=lambda _: None)
        drive.send.assert_called_once()
        self.assertEqual(drive.send.call_args.args[:2], (self.root / '作品.7z.lz4', '作品'))
