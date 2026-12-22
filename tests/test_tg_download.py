"""Offline tests using Telethon's actual iter_download and an in-memory transport."""
import asyncio
from pathlib import Path
import sqlite3
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock

from telethon import TelegramClient, errors, types
from telethon.sessions import MemorySession

from tool.tg_download import BLOCK_SIZE, Downloads, TransferPolicy


class TelegramTransferTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "movie.zip"
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        self.policy = TransferPolicy(db, lambda _: None)
        self.client = TelegramClient(MemorySession(), 1, "test")
        self.content = b"".join(bytes([i]) * BLOCK_SIZE for i in range(16)) + b"end"
        doc = types.Document(id=17, access_hash=42, file_reference=b"x", date=None,
                             mime_type="application/zip", size=len(self.content),
                             dc_id=self.client.session.dc_id, attributes=[])
        self.message = SimpleNamespace(document=doc, file=doc)
        self.batch = Downloads(self.client, self.policy, None, None, False)
        self.active = self.peak = 0
        self.offsets = []
        self.failure = None
        self.client._call = self.transport

    async def transport(self, sender, request):
        self.active += 1
        self.peak = max(self.peak, self.active)
        self.offsets.append(request.offset)
        try:
            await asyncio.sleep(0.002 if request.offset == 0 else 0)
            if self.failure and request.offset == BLOCK_SIZE:
                exc, self.failure = self.failure, None
                raise exc
            return types.upload.File(type=types.storage.FileUnknown(), mtime=0,
                                     bytes=self.content[request.offset:request.offset + request.limit])
        finally:
            self.active -= 1

    async def fetch(self):
        await self.batch.fetch((1, 2), self.path, self.message)
        self.assertEqual(self.path.read_bytes(), self.content)
        self.assertEqual(self.active, 0)
        self.assertEqual(list(self.path.parent.glob("*.part")), [])

    async def test_out_of_order_blocks_and_short_tail(self):
        self.policy.LARGE_FILE = 1
        await self.fetch()
        self.assertEqual(self.peak, 4)

    async def test_recovery_serializes_requests(self):
        self.policy.until = time.time() - 1
        await self.fetch()
        self.assertEqual(self.peak, 1)

    async def test_network_failure_keeps_completed_prefix(self):
        self.failure = ConnectionError("offline")
        await self.fetch()
        self.assertEqual(self.offsets.count(0), 1)
        self.assertEqual(self.offsets.count(BLOCK_SIZE), 2)

    async def test_flood_wait_is_respected_and_saved(self):
        self.failure = errors.FloodWaitError(request=None, capture=1)
        self.client.download_media = AsyncMock()
        started = time.monotonic()
        await self.fetch()
        self.assertGreaterEqual(time.monotonic() - started, 1)
        self.assertTrue(self.policy.db.execute("SELECT until FROM cooldown").fetchone())
        self.client.download_media.assert_not_called()

    async def test_fallback_restarts_cleanly(self):
        self.failure = ValueError("unsupported media")

        async def standard(msg, file, progress_callback):
            self.assertEqual(file.tell(), 0)
            file.write(self.content)
            await progress_callback(len(self.content), len(self.content))

        self.client.download_media = AsyncMock(side_effect=standard)
        await self.fetch()
        self.client.download_media.assert_awaited_once()
