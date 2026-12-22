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
        self.fail_offset = BLOCK_SIZE
        self.always_fail = None
        self.flood_once = None
        self.pause_at = None
        self.client._call = self.transport

    async def transport(self, sender, request):
        self.active += 1
        self.peak = max(self.peak, self.active)
        self.offsets.append(request.offset)
        try:
            await asyncio.sleep(0.002 if request.offset == 0 else 0)
            if self.pause_at is not None and request.offset == self.pause_at:
                self.pause_at = None
                self.policy.pause()
            if self.flood_once and (request.location.id, request.offset) == self.flood_once[:2]:
                seconds = self.flood_once[2]
                self.flood_once = None
                raise errors.FloodWaitError(request=None, capture=seconds)
            if self.always_fail and (request.location.id, request.offset) == self.always_fail[:2]:
                raise self.always_fail[2]
            if self.failure and request.offset == self.fail_offset:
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
        self.assertEqual(self.peak, 8)

    def test_prefetch_width_validation(self):
        for value in (0, 17, True, "8"):
            with self.assertRaisesRegex(ValueError, "TG 并发"):
                TransferPolicy(self.policy.db, lambda _: None, prefetch_width=value)

    def test_block_size_and_speed_limit_validation(self):
        for value in (0, 127 * 1024, 2 * 1024 * 1024, 512 * 1024 + 1, True, "512"):
            with self.assertRaisesRegex(ValueError, "TG 分片大小"):
                TransferPolicy(self.policy.db, lambda _: None, block_size=value)
        for value in (-1, True, "10"):
            with self.assertRaisesRegex(ValueError, "TG 限速"):
                TransferPolicy(self.policy.db, lambda _: None, speed_limit=value)
        policy = TransferPolicy(self.policy.db, lambda _: None,
                                block_size=128 * 1024, speed_limit=1024 * 1024)
        self.assertEqual(policy.block_size, 128 * 1024)
        self.assertEqual(policy.speed_limit, 1024 * 1024)

    async def test_small_file_still_uses_chunked_acceleration(self):
        self.content = b"x" * 700000
        self.message.document.size = len(self.content)
        await self.fetch()
        self.assertEqual(sorted(self.offsets), [0, BLOCK_SIZE])
        self.assertEqual(self.peak, 2)

    async def test_custom_block_size_controls_requests_and_resume(self):
        from tool.tg_download import MIN_BLOCK_SIZE

        self.content = b"a" * MIN_BLOCK_SIZE + b"b" * MIN_BLOCK_SIZE + b"tail"
        self.message.document.size = len(self.content)
        self.policy.block_size = MIN_BLOCK_SIZE
        await self.fetch()
        self.assertEqual(sorted(self.offsets), [0, MIN_BLOCK_SIZE, MIN_BLOCK_SIZE * 2])

    async def test_speed_limit_throttles_shared_rate(self):
        from tool.tg_download import RateLimiter

        limiter = RateLimiter(1_000_000)
        await limiter.consume(500_000)
        started = time.monotonic()
        await limiter.consume(500_000)
        self.assertGreaterEqual(time.monotonic() - started, 0.35)
        unlimited = RateLimiter(0)
        started = time.monotonic()
        await unlimited.consume(10 * 1024**2)
        self.assertLess(time.monotonic() - started, 0.05)

    async def test_pause_stops_requests_and_resume_continues(self):
        self.policy.LARGE_FILE = 1
        self.pause_at = BLOCK_SIZE
        task = asyncio.create_task(self.batch.fetch((1, 2), self.path, self.message))
        await asyncio.sleep(0.2)
        self.assertTrue(self.policy.paused)
        parts = list(self.path.parent.glob(".tg-*.part"))
        self.assertEqual(len(parts), 1)
        self.assertGreater(parts[0].stat().st_size, 0)
        self.assertLess(parts[0].stat().st_size, len(self.content))
        self.assertFalse(self.path.exists())
        frozen = list(self.offsets)
        await asyncio.sleep(0.2)
        self.assertEqual(self.offsets, frozen)
        self.policy.resume()
        await task
        self.assertEqual(self.path.read_bytes(), self.content)
        self.assertEqual(list(self.path.parent.glob("*.part")), [])

    async def test_paused_before_start_issues_no_requests(self):
        self.policy.pause()
        task = asyncio.create_task(self.batch.fetch((1, 2), self.path, self.message))
        await asyncio.sleep(0.15)
        self.assertEqual(self.offsets, [])
        self.assertFalse(self.path.exists())
        self.policy.resume()
        await task
        self.assertEqual(self.path.read_bytes(), self.content)

    def test_apply_settings_validates_atomically(self):
        self.policy.apply_settings(prefetch_width=4, block_size=256 * 1024,
                                   speed_limit=2 * 1024 * 1024)
        self.assertEqual(self.policy.prefetch_width, 4)
        self.assertEqual(self.policy.block_size, 256 * 1024)
        self.assertEqual(self.policy.speed_limit, 2 * 1024 * 1024)
        self.assertEqual(self.policy.limiter.rate, 2 * 1024 * 1024)
        with self.assertRaises(ValueError):
            self.policy.apply_settings(prefetch_width=2, block_size=0)
        self.assertEqual(self.policy.prefetch_width, 4)
        self.assertEqual(self.policy.block_size, 256 * 1024)

    async def test_cdn_redirect_downloads_blocks_in_parallel_and_decrypts(self):
        from telethon.crypto import AES

        content = b"".join(bytes([index]) * BLOCK_SIZE for index in range(16)) + b"end"
        self.content = content
        self.message.document.size = len(content)
        key, iv = b"k" * 32, b"i" * 32

        async def redirect_transport(sender, request):
            return types.upload.FileCdnRedirect(
                dc_id=2, file_token=b"token", encryption_key=key,
                encryption_iv=iv, file_hashes=[])

        class FakeCdn:
            def __init__(self):
                self._sender = object()
                self.calls = 0
                self.closed = False

            async def _call(self, sender, request):
                self.calls += 1
                await asyncio.sleep(0)
                plain = content[request.offset:request.offset + request.limit]
                return types.upload.CdnFile(bytes=AES.encrypt_ige(plain, key, iv))

            async def disconnect(self):
                self.closed = True

        cdn = FakeCdn()
        self.client._call = redirect_transport

        async def get_cdn_client(redirect):
            return cdn

        self.client._get_cdn_client = get_cdn_client
        self.policy.prefetch_width = 4
        await self.fetch()
        self.assertEqual(cdn.calls, 17)
        self.assertTrue(cdn.closed)

    async def test_recovery_keeps_configured_width(self):
        self.policy.until = time.time() - 1
        await self.fetch()
        self.assertEqual(self.peak, 8)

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
        self.fail_offset = 0

        async def standard(msg, file, progress_callback):
            self.assertEqual(file.tell(), 0)
            file.write(self.content)
            await progress_callback(len(self.content), len(self.content))

        self.client.download_media = AsyncMock(side_effect=standard)
        await self.fetch()
        self.client.download_media.assert_awaited_once()

    async def test_midtransfer_unexpected_error_keeps_prefix_without_fallback(self):
        self.policy.LARGE_FILE = 1
        self.failure = ValueError("decrypt failed")
        self.client.download_media = AsyncMock()
        await self.fetch()
        self.client.download_media.assert_not_called()
        self.assertEqual(self.path.read_bytes(), self.content)
        self.assertEqual(self.offsets.count(0), 1)

    async def test_interrupted_partial_resumes_after_restart(self):
        self.always_fail = (17, BLOCK_SIZE, OSError("simulated crash"))
        with self.assertRaises(OSError):
            await self.batch.fetch((1, 2), self.path, self.message)
        parts = list(self.path.parent.glob(".tg-*.part"))
        self.assertEqual(len(parts), 1)
        self.assertEqual(parts[0].stat().st_size, BLOCK_SIZE)
        self.assertFalse(self.path.exists())

        # A new policy/client/batch simulates restarting the application.
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        policy = TransferPolicy(db, lambda _: None)
        client = TelegramClient(MemorySession(), 1, "test")
        client._call = self.transport
        batch = Downloads(client, policy, None, None, False)
        self.always_fail = None
        self.offsets.clear()
        await batch.fetch((1, 2), self.path, self.message)
        self.assertEqual(self.path.read_bytes(), self.content)
        self.assertTrue(self.offsets)
        self.assertEqual(self.offsets[0], BLOCK_SIZE)
        self.assertNotIn(0, self.offsets)
        self.assertEqual(list(self.path.parent.glob("*.part")), [])

    async def test_telegram_timeout_retries_single_block_without_fallback(self):
        self.policy.LARGE_FILE = 1
        self.failure = errors.TimeoutError(request=None)
        self.client.download_media = AsyncMock()
        await self.fetch()
        self.client.download_media.assert_not_called()
        self.assertEqual(self.offsets.count(BLOCK_SIZE), 2)
        self.assertEqual(self.peak, 8)

    async def test_policy_call_retries_telegram_timeout(self):
        calls = 0

        async def action():
            nonlocal calls
            calls += 1
            if calls == 1:
                raise errors.TimeoutError(request=None)
            return "ok"

        self.assertEqual(await self.policy.call(action), "ok")
        self.assertEqual(calls, 2)

    async def test_flood_wait_resumes_same_file_before_next_task(self):
        self.policy.LARGE_FILE = 1
        second = self.path.parent / "second.zip"
        doc2 = types.Document(id=18, access_hash=42, file_reference=b"x", date=None,
                              mime_type="application/zip", size=len(self.content),
                              dc_id=self.client.session.dc_id, attributes=[])
        msg2 = SimpleNamespace(document=doc2, file=doc2)
        self.flood_once = (17, 0, 1)
        order = []
        original = self.batch.fetch

        async def tracked(key, path, msg):
            await original(key, path, msg)
            order.append(path.name)

        self.batch.fetch = tracked
        self.batch.queue.put_nowait(((1, 2), self.path, None, self.message))
        self.batch.queue.put_nowait(((1, 3), second, None, msg2))
        workers = [asyncio.create_task(self.batch.worker()) for _ in range(2)]
        try:
            await self.batch.queue.join()
        finally:
            for worker in workers:
                worker.cancel()
            await asyncio.gather(*workers, return_exceptions=True)
        self.assertEqual(order, ["movie.zip", "second.zip"])
        self.assertEqual(second.read_bytes(), self.content)
        self.assertEqual(self.active, 0)
        self.assertEqual(list(self.path.parent.glob("*.part")), [])
