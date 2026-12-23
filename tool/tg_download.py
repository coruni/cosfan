# -*- coding: utf-8 -*-
"""
Telegram 下载封装 (基于 telethon)
=================================

给 pack_tool 提供「从 Telegram 下载文件」的能力:
  - 凭证: api_id + api_hash + 手机号; 首次登录发验证码, 之后复用 session 免登录
  - 链接: 支持频道/对话链接批量下, 也支持单条消息链接
  - 类型过滤: 图片 / 视频 / 压缩包 / 全部
  - 下载到「保存目录/频道名_ID/」下, 完成后把路径交给打包流程

本模块只依赖 telethon (Python315 已装 1.46)。纯解析函数不联网, 便于测试。
"""

import asyncio
from collections import deque
from contextlib import asynccontextmanager, closing, suppress
import hashlib
import json
import math
import queue
import os
import sqlite3
import threading
import time
import re
from pathlib import Path
if __package__:
    from .processing_history import history, status_for
    from .archive_volumes import discover_volumes, input_key, volume_member
else:
    from processing_history import history, status_for
    from archive_volumes import discover_volumes, input_key, volume_member

# 默认 session 存放位置(登录态复用)
DEFAULT_SESSION_DIR = Path(__file__).resolve().parent / "bin" / "telethon"

# 文件类型过滤: 扩展名集合
IMG_EXTS = {".gif", ".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tif", ".tiff", ".heic", ".avif"}
VIDEO_EXTS = {".mp4", ".mkv", ".mov", ".avi", ".webm", ".flv", ".wmv", ".m4v", ".ts"}
ARCHIVE_EXTS = {".zip", ".7z", ".rar", ".tar", ".gz", ".bz2", ".xz", ".zst", ".iso"}

TYPE_FILTERS = {
    "全部": None,
    "图片": IMG_EXTS,
    "视频": VIDEO_EXTS,
    "压缩包": ARCHIVE_EXTS,
}


# ---------------------------------------------------------------------------
# 链接解析 (纯逻辑, 不联网)
# ---------------------------------------------------------------------------

def parse_tg_link(text):
    """
    解析 Telegram 链接/输入, 返回 dict:
      {"entity": str|int, "msg_id": int|None, "kind": "channel"|"message"}
    支持:
      t.me/<username>            -> 频道/对话, msg_id=None
      t.me/<username>/<id>       -> 单条消息
      t.me/c/<channel_id>/<id>   -> 私密频道单条消息, entity=-100<channel_id>
      t.me/s/<username>          -> 预览链接, 当 username 频道
      @username                  -> 频道/对话
      纯数字                      -> 视为用户/频道 ID
      https://t.me/...           -> 自动去掉协议与 www
    解析失败抛 ValueError。
    """
    s = (text or "").strip().strip('"').strip("'")
    if not s:
        raise ValueError("链接为空")

    # 去掉协议头 / www / 结尾斜杠与 query
    s = re.sub(r"^https?://", "", s, flags=re.I)
    s = re.sub(r"^(www\.)?", "", s, flags=re.I)
    s = s.split("?")[0].split("#")[0].rstrip("/")

    # @username
    if s.startswith("@"):
        name = s[1:]
        if not re.fullmatch(r"[A-Za-z0-9_]{4,32}", name):
            raise ValueError(f"无效用户名: {s}")
        return {"entity": name, "msg_id": None, "kind": "channel"}

    # 纯数字 ID
    if re.fullmatch(r"-?\d+", s):
        return {"entity": int(s), "msg_id": None, "kind": "channel"}

    # t.me/... 路径
    m = re.match(r"t\.me/(.+)$", s, flags=re.I)
    if not m:
        raise ValueError(f"无法识别的链接: {text}")

    path = m.group(1).strip("/")
    parts = [p for p in path.split("/") if p]

    # t.me/c/<channel_id>/<msg_id>
    if parts and parts[0].lower() == "c" and len(parts) >= 2:
        ch = parts[1]
        if not ch.isdigit():
            raise ValueError(f"无效私密频道 ID: {text}")
        entity = int("-100" + ch)
        msg_id = int(parts[2]) if len(parts) >= 3 and parts[2].isdigit() else None
        return {"entity": entity, "msg_id": msg_id,
                "kind": "message" if msg_id else "channel"}

    # t.me/s/<username>  (预览链接)
    if parts and parts[0].lower() == "s" and len(parts) >= 2:
        parts = parts[1:]

    if not parts:
        raise ValueError(f"链接缺少频道名: {text}")

    name = parts[0]
    if not re.fullmatch(r"[A-Za-z0-9_]{4,32}", name):
        raise ValueError(f"无效频道名: {name}")

    msg_id = None
    if len(parts) >= 2:
        if not parts[1].isdigit():
            raise ValueError(f"无效消息 ID: {parts[1]}")
        msg_id = int(parts[1])

    return {"entity": name, "msg_id": msg_id,
            "kind": "message" if msg_id else "channel"}


def type_allowed(name, type_filter):
    """按文件扩展名判断是否允许下载。type_filter 为 None 或扩展名集合。"""
    if name.lower().endswith(".7z.lz4"):
        return False
    if type_filter is None:
        return True
    ext = Path(name).suffix.lower()
    return ext in type_filter or (type_filter == ARCHIVE_EXTS and volume_member(Path(name).name) is not None)


def message_filename(msg):
    """从 telethon Message 里取文件名; 取不到返回 None。"""
    try:
        if msg.file and msg.file.name:
            return msg.file.name
    except Exception:  # noqa: BLE001
        pass
    # 图片没有文件名时给个占位
    if getattr(msg, "photo", None):
        return None
    return None


def safe_dirname(name, fallback="tg"):
    """把频道名转成安全的目录名(去掉 Windows 非法字符)。"""
    name = (name or "").strip() or fallback
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name)
    name = name.strip(". ")
    return name or fallback


# ---------------------------------------------------------------------------
# Telegram 客户端 (联网)
# ---------------------------------------------------------------------------

def crypto_backend():
    """返回当前 telethon 加密后端说明, 用于日志提示下载加速是否生效。"""
    try:
        import cryptg  # noqa: F401
        return "cryptg(C加速, 推荐)"
    except Exception:  # noqa: BLE001
        return "纯Python(慢, 建议 pip install cryptg)"


BLOCK_SIZE = 512 * 1024
MIN_BLOCK_SIZE = 128 * 1024
MAX_BLOCK_SIZE = 1024 * 1024
DEFAULT_PREFETCH_WIDTH = 8
MAX_PREFETCH_WIDTH = 16
MAX_BLOCK_RETRIES = 3
MAX_NETWORK_RETRIES = 4


def validate_block_size(block_size):
    """Telegram 分片大小必须是 4KB 对齐且不超过 1MB。"""
    if isinstance(block_size, bool) or not isinstance(block_size, int) \
            or not MIN_BLOCK_SIZE <= block_size <= MAX_BLOCK_SIZE or block_size % 4096:
        raise ValueError(
            f"TG 分片大小需为 {MIN_BLOCK_SIZE // 1024}-{MAX_BLOCK_SIZE // 1024} KB "
            "之间且为 4KB 的整数倍")
    return block_size


def validate_speed_limit(speed_limit):
    """下载限速（字节/秒），0 表示不限速。"""
    if isinstance(speed_limit, bool) or not isinstance(speed_limit, int) or speed_limit < 0:
        raise ValueError("TG 限速需为不小于 0 的整数（字节/秒，0 表示不限）")
    return speed_limit


class TransferControl:
    """跨线程暂停/继续开关：GUI 线程控制，下载事件循环等待。"""

    def __init__(self):
        self._resume = threading.Event()
        self._resume.set()

    @property
    def paused(self):
        return not self._resume.is_set()

    def pause(self):
        self._resume.clear()

    def resume(self):
        self._resume.set()

    async def wait(self):
        while not self._resume.is_set():
            await asyncio.sleep(0.1)


def validate_prefetch_width(prefetch_width):
    if isinstance(prefetch_width, bool) or not isinstance(prefetch_width, int) \
            or not 1 <= prefetch_width <= MAX_PREFETCH_WIDTH:
        raise ValueError(f"TG 并发需为 1-{MAX_PREFETCH_WIDTH} 之间的整数")
    return prefetch_width


class RateLimiter:
    """所有下载共享的限速器，按字节匀速放行；0 表示不限速。"""

    def __init__(self, bytes_per_second=0):
        self.rate = validate_speed_limit(bytes_per_second)
        self.next_time = 0.0
        self.lock = asyncio.Lock()

    def set_rate(self, bytes_per_second):
        self.rate = validate_speed_limit(bytes_per_second)
        self.next_time = 0.0

    async def consume(self, amount):
        if not self.rate or amount <= 0:
            return
        async with self.lock:
            now = time.monotonic()
            start = max(now, self.next_time)
            self.next_time = start + amount / self.rate
            delay = start - now
        if delay > 0:
            await asyncio.sleep(delay)


def partial_path(path, key, msg, size):
    """Stable hidden temp file so interrupted downloads resume after restart."""
    document_id = getattr(getattr(msg, "document", None), "id", None)
    ident = f"{path.name}\0{key[0]}\0{key[1]}\0{document_id}\0{size}"
    digest = hashlib.sha256(ident.encode("utf-8")).hexdigest()[:16]
    return path.parent / f".tg-{digest}.part"


class TransferPolicy:
    """同一 Telegram 会话共用等待期限和下载配额。"""

    LARGE_FILE = 500 * 1024**2
    RECOVERY_SECONDS = 120
    NETWORK_RETRIES = MAX_NETWORK_RETRIES

    def __init__(self, db, log, cooldown_callback=None, prefetch_width=DEFAULT_PREFETCH_WIDTH,
                 block_size=BLOCK_SIZE, speed_limit=0, control=None):
        self.cooldown_callback = cooldown_callback
        self.db = db
        self.log = log
        self.prefetch_width = validate_prefetch_width(prefetch_width)
        self.block_size = validate_block_size(block_size)
        self.speed_limit = validate_speed_limit(speed_limit)
        self.limiter = RateLimiter(speed_limit)
        self.control = control or TransferControl()
        db.execute("CREATE TABLE IF NOT EXISTS cooldown (id INTEGER PRIMARY KEY, until REAL)")
        row = db.execute("SELECT until FROM cooldown WHERE id=1").fetchone()
        self.until = row[0] if row else 0
        self.slots = asyncio.Semaphore(2)
        self.admission = asyncio.Lock()
        if self.until > time.time():
            if self.cooldown_callback:
                self.cooldown_callback(self.until)
            log(f"[TG] 恢复限流等待，剩余 {math.ceil(self.until - time.time())} 秒")

    @property
    def paused(self):
        return self.control.paused

    def pause(self):
        self.control.pause()

    def resume(self):
        self.control.resume()

    async def wait_if_paused(self):
        await self.control.wait()

    def apply_settings(self, prefetch_width=None, block_size=None, speed_limit=None):
        """下载进行中也能热更新并发、分片和限速（分片从下一个文件生效）。"""
        width = self.prefetch_width if prefetch_width is None else validate_prefetch_width(prefetch_width)
        block = self.block_size if block_size is None else validate_block_size(block_size)
        speed = self.speed_limit if speed_limit is None else validate_speed_limit(speed_limit)
        self.prefetch_width = width
        self.block_size = block
        self.speed_limit = speed
        if speed_limit is not None:
            self.limiter.set_rate(speed)
        return width, block, speed

    async def throttle(self, amount):
        """按下载字节数限速，所有并发文件共享同一速率。"""
        await self.limiter.consume(amount)

    async def wait(self):
        while (delay := self.until - time.time()) > 0:
            await asyncio.sleep(delay)

    async def call(self, action):
        from telethon import errors
        failures = 0
        while True:
            await self.wait()
            try:
                return await action()
            except (errors.FloodWaitError, errors.FloodPremiumWaitError) as exc:
                self.until = max(self.until, time.time() + max(1, exc.seconds) + 1)
                with self.db:
                    self.db.execute("INSERT OR REPLACE INTO cooldown VALUES (1, ?)", (self.until,))
                if self.cooldown_callback:
                    self.cooldown_callback(self.until)
                self.log(f"[TG] {type(exc).__name__}，等待 {math.ceil(self.until-time.time())} 秒，恢复后继续按当前并发路数分块下载")
            except (ConnectionError, asyncio.TimeoutError,
                    errors.ServerError, errors.TimedOutError) as exc:
                if failures >= self.NETWORK_RETRIES:
                    raise
                delay = min(2 ** failures, 30)
                failures += 1
                self.log(f"[TG] {type(exc).__name__}，{delay} 秒后重试 ({failures}/{self.NETWORK_RETRIES})")
                await asyncio.sleep(delay)

    @asynccontextmanager
    async def transfer(self, size):
        # 大文件独占两个名额。等待名额时可能收到新的 FloodWait，必须重新判断。
        acquired = 0
        try:
            async with self.admission:
                while True:
                    await self.wait()
                    required = 2 if size > self.LARGE_FILE or time.time() < self.until + self.RECOVERY_SECONDS else 1
                    if acquired >= required:
                        break
                    await self.slots.acquire()
                    acquired += 1
            yield
        finally:
            for _ in range(acquired):
                self.slots.release()


async def download_blocks(client, document, stream, size, progress, policy, block_size=BLOCK_SIZE):
    """Keep a bounded window in flight. Only commit contiguous, verified blocks."""
    from telethon import errors
    from telethon.client import downloads as _downloads
    block_size = validate_block_size(block_size)

    class _NeverRedirect(Exception):
        pass

    redirect_error = getattr(_downloads, "_CdnRedirect", _NeverRedirect)
    cdn_state = {"redirect": None, "client": None, "lock": asyncio.Lock()}

    async def ensure_cdn(redirect):
        async with cdn_state["lock"]:
            if cdn_state["redirect"] is None:
                cdn_client = await client._get_cdn_client(redirect)
                # 超时交给分块级重试统一处理，避免 telethon 内层重复等待并反复打印告警。
                cdn_client._request_retries = 2
                cdn_client._raise_last_call_error = True
                cdn_state["redirect"] = redirect
                cdn_state["client"] = cdn_client
                policy.log(f"[TG] 文件走 CDN 数据中心 {redirect.dc_id}，{policy.prefetch_width} 路并发下载")
        return cdn_state["redirect"], cdn_state["client"]

    async def read_cdn(offset):
        from telethon.crypto import AES
        from telethon.tl import functions, types

        redirect = cdn_state["redirect"]
        cdn_client = cdn_state["client"]
        request = functions.upload.GetCdnFileRequest(
            redirect.file_token, offset=offset, limit=block_size)
        result = await cdn_client._call(cdn_client._sender, request)
        if isinstance(result, types.upload.CdnFileReuploadNeeded):
            await client._call(client._sender, functions.upload.ReuploadCdnFileRequest(
                file_token=redirect.file_token, request_token=result.request_token))
            result = await cdn_client._call(cdn_client._sender, request)
        try:
            chunk = AES.decrypt_ige(result.bytes, redirect.encryption_key,
                                    redirect.encryption_iv)
        except Exception as exc:  # noqa: BLE001
            raise ConnectionError(f"CDN 分块解密失败，偏移 {offset}") from exc
        expected = min(block_size, size - offset)
        if len(chunk) < expected:
            raise ConnectionError(f"CDN 分块长度异常，偏移 {offset}")
        return chunk[:expected]

    async def read(offset):
        await policy.wait_if_paused()
        await policy.wait()
        if cdn_state["redirect"] is not None:
            chunk = await read_cdn(offset)
        else:
            try:
                async with client.iter_download(document, offset=offset, limit=1,
                                               request_size=block_size, file_size=size) as iterator:
                    try:
                        chunk = await iterator.__anext__()
                    except StopAsyncIteration:
                        chunk = b""
            except redirect_error as exc:
                await ensure_cdn(exc.cdn_redirect)
                chunk = await read_cdn(offset)
        if len(chunk) != min(block_size, size - offset):
            raise ConnectionError(f"分块长度异常，偏移 {offset}")
        return chunk

    async def read_block(offset):
        """单个分块超时/中断时只重试该分块，不打断整个并发窗口。"""
        failures = 0
        while True:
            try:
                return await read(offset)
            except (errors.TimedOutError, errors.ServerError, ConnectionError,
                    asyncio.TimeoutError) as exc:
                failures += 1
                if failures > MAX_BLOCK_RETRIES:
                    raise
                delay = min(2 ** (failures - 1), 8)
                policy.log(f"[TG] 分块偏移 {offset} 读取失败：{type(exc).__name__}，"
                           f"{delay} 秒后重试 ({failures}/{MAX_BLOCK_RETRIES})")
                await asyncio.sleep(delay)
                await policy.wait_if_paused()

    pending = deque()
    offset = stream.tell()
    try:
        while stream.tell() < size:
            await policy.wait_if_paused()
            # 等待限流结束后仍保持用户配置的分块并发路数，不再降为 1 路。
            window = policy.prefetch_width
            while len(pending) < window and offset < size:
                # Stop issuing new requests when a later block already failed.
                if any(task.done() and task.exception() for task in pending):
                    break
                pending.append(asyncio.create_task(read_block(offset)))
                offset += block_size
            block = await pending.popleft()
            stream.write(block)
            await progress(stream.tell(), size)
    finally:
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        if cdn_state["client"] is not None:
            try:
                await cdn_state["client"].disconnect()
            except Exception:  # noqa: BLE001
                pass


class Downloads:
    """批量和监听共用下载记录。分卷在排队前登记，完成后按组提交。"""

    def __init__(self, client, policy, file_callback, progress, monitoring, task_callback=None):
        self.task_callback = task_callback
        self.monitoring = monitoring
        self.client = client
        self.policy = policy
        self.log = policy.log
        self.callback = file_callback
        self.progress = progress
        self.queue = asyncio.Queue(maxsize=32)
        self.groups = {}
        self.emitted_groups = {}
        self.active = set()
        self.files = []
        self.count = self.failed = self.skipped = 0
        self.db = policy.db
        self.db.execute("""CREATE TABLE IF NOT EXISTS downloads (
            chat INTEGER, message INTEGER, path TEXT COLLATE NOCASE UNIQUE, family TEXT, complete INTEGER, queued INTEGER,
            PRIMARY KEY(chat, message))""")

        self.db.execute("CREATE INDEX IF NOT EXISTS pending ON downloads(family, complete)")
        # 旧版可能把紧贴标题的编号包当作独立文件。恢复下载前统一分组键。
        with self.db:
            pending = self.db.execute("SELECT path, family FROM downloads WHERE queued=0").fetchall()
            for raw_path, previous in pending:
                path = Path(raw_path)
                family = json.dumps(input_key(path)) if volume_member(path.name) else None
                if family != previous:
                    self.db.execute("UPDATE downloads SET family=? WHERE path=?", (family, raw_path))

    def update_task(self, path, status):
        if self.task_callback:
            self.task_callback(str(path), status)

    def status(self, chat, mid):
        if (chat, mid) in self.active:
            return "下载中"
        row = self.db.execute("SELECT path, complete FROM downloads WHERE chat=? AND message=?",
                              (chat, mid)).fetchone()
        if not row:
            return "未下载"
        path = Path(row[0])
        if row[1]:
            status = status_for(self.records, path)
            if status:
                return status
            if path.is_file():
                return "已下载"
        return "待补下载"

    def register(self, chat, folder, msg):
        key = (chat, msg.id)
        if key in self.active:
            return
        row = self.db.execute("SELECT path, complete FROM downloads WHERE chat=? AND message=?", key).fetchone()
        if row and row[1] and self.status(chat, msg.id) in ("已处理", "待重试上传"):
            self.skipped += 1
            return
        if row:
            path = Path(row[0])
        else:
            ext = getattr(msg.file, "ext", None) or (".jpg" if msg.photo else ".bin")
            name = safe_dirname(message_filename(msg) or f"msg_{msg.id}{ext}", f"msg_{msg.id}.bin")
            if name.split(".")[0].upper() in {"CON", "PRN", "AUX", "NUL"}:
                name = "_" + name
            path = folder / name
            member = volume_member(name)
            if path.exists() or self.db.execute("SELECT 1 FROM downloads WHERE path=?", (str(path),)).fetchone():
                if member and not (member[0].endswith("-legacy") and member[2] == 0):
                    self.log(f"[TG] 压缩包重名，保留原文件并跳过 {name}，消息 {msg.id}")
                    self.failed += 1
                    return
                path = folder / f"{msg.id}_{name}"
                if path.exists():
                    raise FileExistsError(path)
            family = json.dumps(input_key(path)) if volume_member(path.name) else None
            with self.db:
                self.db.execute("INSERT INTO downloads VALUES (?,?,?,?,0,0)",
                                (*key, str(path), family))
        group = None
        if volume_member(path.name):
            group = input_key(path)
            if row:
                with self.db:
                    self.db.execute("UPDATE downloads SET family=? WHERE chat=? AND message=?",
                                    (json.dumps(group), *key))
        if row and row[1] and not path.is_file():
            with self.db:
                self.db.execute("UPDATE downloads SET complete=0 WHERE chat=? AND message=?", key)
        if row and row[1] and path.is_file():
            self.downloaded(path, group)
            return
        self.update_task(path, "等待下载")
        self.active.add(key)
        return key, path, group, msg

    def downloaded(self, path, group):
        # .zip / .rar 也可能是旧式分卷的主文件。下载完成时再查一次，
        # 只有已登记同名 .z01 / .r00 等副卷才需要等待下载队列。
        if group and group[1].endswith("-legacy") and path.suffix.lower() in (".zip", ".rar"):
            sibling = self.db.execute(
                "SELECT 1 FROM downloads WHERE family=? AND path<>? LIMIT 1",
                (json.dumps(group), str(path)),
            ).fetchone()
            if not sibling:
                group = None
        if not group:
            self.emit(path)
            return
        self.groups[group] = (path, time.monotonic())
        self.update_task(path, "等待同组文件")

    def emit(self, path, members=None):
        for member in members or (path,):
            self.update_task(member, None)
        if self.callback:
            self.callback(str(path))

        with self.db:
            self.db.executemany("UPDATE downloads SET queued=1 WHERE path=?",
                                [(str(p),) for p in (members or (path,))])

    def flush(self, quiet=0):
        for group, (path, touched) in list(self.groups.items()):
            if time.monotonic() - touched < quiet:
                continue
            if self.db.execute("SELECT 1 FROM downloads WHERE family=? AND complete=0", (json.dumps(group),)).fetchone():
                self.log(f"[TG] {path.name} 同组仍有未完成的文件，保留待补齐")
                del self.groups[group]  # 下一卷下载结束时会再次登记
                continue
            try:
                volumes = discover_volumes(path)
                paths = volumes.files if volumes else (path,)
                expected = {Path(row[0]) for row in self.db.execute(
                    "SELECT path FROM downloads WHERE family=?", (json.dumps(group),))}
                if set(paths) != expected:
                    raise ValueError("同目录分卷与本次下载记录不一致")
                if not all(p.is_file() for p in paths):
                    raise ValueError("文件尚未就绪")
                if volumes and group in self.emitted_groups:
                    for item in paths:
                        if item in self.emitted_groups[group]:
                            self.update_task(item, None)
                        else:
                            self.update_task(item, "分卷迟到，请检查已提交的整包")
                    self.log(f"[TG] {volumes.name} 已整组入队，不重复投稿")
                else:
                    self.emit(paths[0], paths)
                    if volumes:
                        self.emitted_groups[group] = set(paths)
            except (OSError, ValueError) as exc:
                self.log(f"[TG] 暂不处理 {path.name}，{exc}")
            del self.groups[group]

    async def worker(self):
        while True:
            key, path, group, msg = await self.queue.get()
            try:
                await self.fetch(key, path, msg)
                with self.db:
                    self.db.execute("UPDATE downloads SET complete=1 WHERE chat=? AND message=?", key)
                self.count += 1
                if not self.monitoring:
                    self.files.append(str(path))
                self.downloaded(path, group)
                self.log(f"[TG] 已下载 {path.name}")
            except Exception as exc:
                self.failed += 1
                self.update_task(path, "下载失败")
                self.log(f"[TG] 下载失败 {path.name}，{exc}")
            finally:
                self.active.discard(key)
                self.queue.task_done()

    async def fetch(self, key, path, msg):
        from telethon import errors
        path.parent.mkdir(parents=True, exist_ok=True)
        size = getattr(msg.file, "size", 0) or 0

        document_id = getattr(getattr(msg, "document", None), "id", None)
        partial = partial_path(path, key, msg, size)
        block_size = self.policy.block_size
        # 始终优先走分块并发下载；仅当 telethon 不支持或下载方式不兼容时回退。
        segmented = size > 0 and document_id is not None and hasattr(self.client, "iter_download")
        samples = deque()
        last_update = 0
        started = None
        metered = 0

        async def progress(done, total):
            nonlocal last_update, metered
            await self.policy.wait_if_paused()
            if done > metered:
                await self.policy.throttle(done - metered)
                metered = done
            now = time.monotonic()
            if done == total or now - last_update >= 0.25:
                samples.append((now, done))
                while len(samples) > 2 and samples[1][0] <= now - 4:
                    samples.popleft()
                elapsed = now - samples[0][0]
                prefix = "已暂停 " if self.policy.paused else "下载中 "
                status = f"{prefix}{done / total:.1%}" if total else prefix.strip()
                if elapsed >= 0.25:
                    rate = (done - samples[0][1]) / elapsed
                    status += f" · {rate / 1024**2:.2f} MiB/s" if rate >= 1024**2 else f" · {rate / 1024:.0f} KiB/s"
                self.update_task(path, status)
                last_update = now
            if self.progress:
                self.progress(done, total, path.name, self.count)
            await self.policy.wait()

        async def pause_notifier():
            while True:
                await asyncio.sleep(0.2)
                if self.policy.paused:
                    try:
                        done = stream.tell()
                    except (OSError, ValueError):
                        return
                    label = f"已暂停 {done / size:.1%}" if size else "已暂停"
                    self.update_task(path, label)

        async def attempt():
            nonlocal segmented, started, metered
            if started is None:
                started = time.monotonic()
            self.update_task(path, "下载中")
            if segmented:
                width = self.policy.prefetch_width
                offset = stream.tell()
                suffix = "（断点续传）" if offset else ""
                self.log(f"[TG] {path.name} · {width} 路分块（{block_size // 1024}KB），从 {offset} 字节开始{suffix}")
                samples.clear()
                samples.append((time.monotonic(), offset))
                metered = offset
                if offset:
                    await progress(offset, size)
                try:
                    await download_blocks(self.client, msg.document, stream, size,
                                          progress, self.policy, block_size)
                except (errors.FloodWaitError, errors.FloodPremiumWaitError,
                        errors.FileReferenceExpiredError, errors.FilerefUpgradeNeededError,
                        errors.ServerError, errors.TimedOutError,
                        ConnectionError, asyncio.TimeoutError):
                    raise
                except OSError:
                    raise
                except Exception as exc:
                    written = stream.tell()
                    if written > 0:
                        # 已有进度时不能回退到标准下载（会从头重下），按网络类错误重试并保留断点。
                        raise ConnectionError(
                            f"分块下载中断，已保留 {written} 字节：{type(exc).__name__}: {exc}") from exc
                    # Telethon handles CDN redirects and special media via download_media.
                    self.log(f"[TG] {type(exc).__name__}，改用标准下载 {path.name}")
                    segmented = False
            if not segmented:
                stream.seek(0)
                stream.truncate(0)
                samples.clear()
                samples.append((time.monotonic(), 0))
                metered = 0
                await self.client.download_media(msg, file=stream, progress_callback=progress)
            stream.flush()
            actual = stream.tell()
            if not actual or (size and actual != size):
                raise ConnectionError(f"文件不完整 {actual}/{size}")

        # Keep the verified prefix on disk across retries and app restarts, but
        # never expose a partial file under the final name.
        mode = "r+b" if partial.exists() else "w+b"
        with partial.open(mode) as stream:
            notifier = asyncio.create_task(pause_notifier())
            try:
                existing = stream.seek(0, os.SEEK_END)
                if segmented and existing and existing <= size:
                    resume = existing if existing >= size else (existing // block_size) * block_size
                    stream.seek(resume)
                    stream.truncate(resume)
                    if resume:
                        self.log(f"[TG] {path.name} · 发现未完成临时文件，从 {resume} 字节断点续传")
                else:
                    stream.seek(0)
                    stream.truncate(0)
                try:
                    # Hold the transfer slot across FloodWait/network retries so
                    # the interrupted file resumes first instead of handing the
                    # slot to the next queued download.
                    async with self.policy.transfer(size):
                        try:
                            await self.policy.call(attempt)
                        except (errors.FileReferenceExpiredError, errors.FilerefUpgradeNeededError):
                            msg = await self.policy.call(
                                lambda: self.client.get_messages(key[0], ids=key[1]))
                            if not msg or getattr(getattr(msg, "document", None), "id", None) != document_id:
                                raise ValueError("原消息已删除或文件已更换")
                            await self.policy.call(attempt)
                        stream.flush()
                        stream.close()
                        if path.exists():
                            raise FileExistsError(path)
                        os.replace(partial, path)
                    if size > 0:
                        elapsed = max(time.monotonic() - started, 0.001)
                        self.log(f"[TG] {path.name} · 用时 {elapsed:.1f} 秒，平均 {size / elapsed / 1024**2:.2f} MiB/s")
                finally:
                    stream.close()
            finally:
                notifier.cancel()
                with suppress(asyncio.CancelledError):
                    await notifier
                stream.close()


class TGClient:
    """每次操作在工作线程内创建连接，整个操作只使用一个事件循环。"""

    def __init__(self, api_id, api_hash, phone, session_path, log, state_dir=None, cooldown_callback=None,
                 task_callback=None, prefetch_width=DEFAULT_PREFETCH_WIDTH,
                 block_size=BLOCK_SIZE, speed_limit=0, control=None):
        self.prefetch_width = validate_prefetch_width(prefetch_width)
        self.block_size = validate_block_size(block_size)
        self.speed_limit = validate_speed_limit(speed_limit)
        self.control = control or TransferControl()
        self.active_policy = None
        self.task_callback = task_callback
        self.cooldown_callback = cooldown_callback
        from telethon import TelegramClient
        self.factory = TelegramClient
        self.api_id = int(api_id)
        self.api_hash = api_hash.strip()
        if not self.api_hash:
            raise ValueError("api_hash 不能为空")
        self.phone = phone.strip()
        self.session = Path(session_path)
        self.state_dir = Path(state_dir or self.session.parent)
        self.log = log

    def login(self, code_callback, password_callback=None):
        return asyncio.run(self._run(code_callback, password_callback))

    def apply_settings(self, prefetch_width=None, block_size=None, speed_limit=None):
        """热更新当前下载/监听中的设置；空闲时仅校验并保存给下次使用。"""
        width = self.prefetch_width if prefetch_width is None else validate_prefetch_width(prefetch_width)
        block = self.block_size if block_size is None else validate_block_size(block_size)
        speed = self.speed_limit if speed_limit is None else validate_speed_limit(speed_limit)
        self.prefetch_width = width
        self.block_size = block
        self.speed_limit = speed
        policy = self.active_policy
        if policy is not None:
            policy.apply_settings(prefetch_width=width, block_size=block, speed_limit=speed)
            return True
        return False

    def download(self, links, save_dir, type_filter=None, limit=0, code_callback=None,
                 password_callback=None, progress_callback=None, file_callback=None):
        return asyncio.run(self._run(code_callback, password_callback, links, save_dir,
                                     type_filter, limit, progress_callback, file_callback))

    def monitor(self, links, save_dir, type_filter=None, *, stop_event,
                code_callback=None, password_callback=None, file_callback=None,
                volume_quiet_seconds=45, requests=None, on_history=None):
        self.requests = requests
        self.on_history = on_history
        async def listen():
            task = asyncio.create_task(self._run(code_callback, password_callback, links,
                save_dir, type_filter, 0, None, file_callback, volume_quiet_seconds))
            while not task.done():
                if stop_event.is_set():
                    task.cancel()
                    break
                await asyncio.wait([task], timeout=0.25)
            with suppress(asyncio.CancelledError):
                await task
        asyncio.run(listen())

    async def _run(self, code, password, links=None, save_dir=None, file_filter=None,
                   limit=0, progress=None, callback=None, quiet=None):
        from telethon import errors
        self.session.parent.mkdir(parents=True, exist_ok=True)
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.log(f"[TG] 加密后端 {crypto_backend()}")
        with closing(sqlite3.connect(self.state_dir / (self.session.name + "-downloads.sqlite3"))) as db:
            policy = TransferPolicy(db, self.log, self.cooldown_callback,
                                    prefetch_width=self.prefetch_width,
                                    block_size=self.block_size, speed_limit=self.speed_limit,
                                    control=self.control)
            self.active_policy = policy
            speed_note = (f"，限速 {policy.speed_limit / 1024**2:.2f} MiB/s"
                          if policy.speed_limit else "，不限速")
            self.log(f"[TG] 分块加速始终启用：分片 {policy.block_size // 1024}KB，"
                     f"{policy.prefetch_width} 路并发{speed_note}")
            await policy.wait()
            client = self.factory(str(self.session), self.api_id, self.api_hash,
                                  flood_sleep_threshold=0, request_retries=2,
                                  raise_last_call_error=True)
            try:
                await policy.call(client.connect)
                if not await policy.call(client.is_user_authorized):
                    if not self.phone or not code:
                        raise ValueError("首次登录需要手机号和验证码")
                    sent = await policy.call(lambda: client.send_code_request(self.phone))
                    value = code().strip()
                    if not value:
                        raise ValueError("验证码为空")
                    try:
                        await policy.call(lambda: client.sign_in(self.phone, value,
                                                               phone_code_hash=sent.phone_code_hash))
                    except errors.SessionPasswordNeededError:
                        if not password:
                            raise ValueError("需要两步验证密码")
                        secret = password().strip()
                        await policy.call(lambda: client.sign_in(password=secret))
                if links is None:
                    return
                batch = Downloads(client, policy, callback, progress, quiet is not None, self.task_callback)
                workers = [asyncio.create_task(batch.worker()) for _ in range(2)]
                try:
                    with history(self.state_dir) as batch.records:
                        await self._collect(batch, links, Path(save_dir).resolve(), file_filter, limit, quiet)
                finally:
                    for task in workers:
                        task.cancel()
                    await asyncio.gather(*workers, return_exceptions=True)
                    self.log(f"[TG] 下载 {batch.count}，已跳过 {batch.skipped}，失败 {batch.failed}")
                return batch.files
            finally:
                self.active_policy = None
                await client.disconnect()

    async def _collect(self, batch, links, root, file_filter, limit, quiet):
        from telethon import events, utils
        client = batch.client
        call = batch.policy.call
        cache = {}
        folders = {}
        sources = {}
        def retry_target(path):
            row = batch.db.execute("SELECT chat, message FROM downloads WHERE path=?", (str(path),)).fetchone()
            if not row:
                raise ValueError(f"找不到下载记录 {path}")
            return row

        for link in links:
            if isinstance(link, Path):
                chat, mid = retry_target(link)
                folders[chat] = link.parent
                sources[chat, mid] = chat
                continue
            info = parse_tg_link(link)
            target = info["entity"]
            if isinstance(target, str):
                target = target.lower()
            if target not in cache:
                cache[target] = await call(lambda: client.get_entity(target))
            entity = cache[target]
            chat = utils.get_peer_id(entity)
            title = getattr(entity, "title", None) or getattr(entity, "username", None)
            folders[chat] = root / f"{safe_dirname(title)}_{chat}"
            sources[chat, info["msg_id"]] = entity

        def allowed(msg):
            if not msg or not (getattr(msg, "photo", None) or getattr(msg, "document", None)):
                return
            name = message_filename(msg) or ""
            mime = (getattr(msg.file, "mime_type", "") or "").lower()
            if name.lower().endswith(".7z.lz4"):
                return False
            return type_allowed(name, file_filter) or self._mime_allowed(mime, file_filter)

        async def enqueue(chat, msg):
            if not allowed(msg):
                return
            try:
                job = batch.register(chat, folders[chat], msg)
                if job:
                    await batch.queue.put(job)
            except (OSError, sqlite3.IntegrityError) as exc:
                batch.failed += 1
                self.log(f"[TG] 无法保存消息 {msg.id}，{exc}")

        if quiet is not None:
            offsets = {}
            listed = {}

            async def handle_request(action, selection):
                if action == "retry":
                    for path in selection:
                        chat, mid = retry_target(path)
                        if chat not in folders:
                            raise ValueError("文件不属于当前监听频道，请停止监听后重试")
                        msg = await call(lambda: client.get_messages(chat, ids=mid))
                        if not msg:
                            raise ValueError(f"原消息已删除 {mid}")
                        await enqueue(chat, msg)
                    return
                if action == "download":
                    pending = {}
                    for chat, mid in selection:
                        if (chat, mid) in listed and batch.status(chat, mid) not in (
                                "已处理", "下载中", "待重试上传"):
                            pending.setdefault(chat, []).append(mid)
                    for chat, ids in pending.items():
                        for index in range(0, len(ids), 100):
                            chunk = ids[index:index + 100]
                            messages = await call(lambda: client.get_messages(chat, ids=chunk))
                            for msg in messages:
                                await enqueue(chat, msg)
                elif action in ("first", "more"):
                    if action == "first":
                        offsets.clear()
                        listed.clear()
                    for chat, folder in folders.items():
                        offset = offsets.get(chat, 0)
                        if offset is None:
                            continue
                        page = await call(lambda: client.get_messages(chat, limit=100, offset_id=offset))
                        for msg in page:
                            if allowed(msg):
                                name = message_filename(msg) or f"msg_{msg.id}{msg.file.ext or ''}"
                                listed[chat, msg.id] = (folder.name, name, msg.file.size or 0)
                        offsets[chat] = page[-1].id if len(page) == 100 else None
                rows = [(key, *info, batch.status(*key)) for key, info in listed.items()]
                self.on_history((rows, any(x is not None for x in offsets.values())))

            async def receive(event):
                await enqueue(event.chat_id, event.message)

            client.add_event_handler(receive, events.NewMessage(chats=list(folders)))
            self.log(f"[TG] 正在监听 {len(folders)} 个频道")
            try:
                # 只恢复曾经登记过的消息，不扫描频道历史。
                for chat in folders:
                    pending = batch.db.execute(
                        "SELECT message, path, complete FROM downloads WHERE chat=? AND queued=0",
                        (chat,)).fetchall()
                    for mid, raw_path, complete in pending:
                        path = Path(raw_path)
                        if path.parent != folders[chat] or not type_allowed(path.name, file_filter):
                            continue
                        if complete and status_for(batch.records, path) in ("已处理", "待重试上传"):
                            continue
                        if complete and path.is_file():
                            batch.downloaded(path, input_key(path) if volume_member(path.name) else None)
                        else:
                            await enqueue(chat, await call(lambda: client.get_messages(chat, ids=mid)))
                while client.is_connected():
                    await asyncio.sleep(1)
                    if self.requests is not None:
                        try:
                            request = self.requests.get_nowait()
                        except queue.Empty:
                            pass
                        else:
                            try:
                                await handle_request(*request)
                            except Exception as exc:
                                self.log(f"[TG] 历史操作失败，{exc}")
                                self.on_history(str(exc))
                    batch.flush(max(5, quiet))
                raise ConnectionError("Telegram 连接已断开")
            finally:
                client.remove_event_handler(receive)

        for (chat, message_id), entity in sources.items():
            if message_id is not None:
                await enqueue(chat, await call(lambda: client.get_messages(entity, ids=message_id)))
                continue
            offset = scanned = 0
            while not limit or scanned < limit:
                count = min(100, limit - scanned) if limit else 100
                page = await call(lambda: client.get_messages(entity, limit=count, offset_id=offset))
                if not page:
                    break
                for msg in page:
                    await enqueue(chat, msg)
                scanned += len(page)
                if len(page) < count or page[-1].id == offset:
                    break
                offset = page[-1].id
                await asyncio.sleep(1)
        await batch.queue.join()
        batch.flush()

    @staticmethod
    def _mime_allowed(mime, type_filter):
        if not mime or type_filter is None:
            return False
        m = mime.lower()
        if type_filter == IMG_EXTS:
            return m.startswith("image/")
        if type_filter == VIDEO_EXTS:
            return m.startswith("video/")
        if type_filter == ARCHIVE_EXTS:
            return ("zip" in m or "x-7z" in m or "rar" in m or "tar" in m
                    or "gzip" in m or "x-compressed" in m)
        return False
