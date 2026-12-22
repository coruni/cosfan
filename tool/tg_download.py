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
import json
import math
import queue
import os
import sqlite3
import tempfile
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


class TransferPolicy:
    """同一 Telegram 会话共用等待期限和下载配额。"""

    LARGE_FILE = 500 * 1024**2
    RECOVERY_SECONDS = 120

    def __init__(self, db, log, cooldown_callback=None):
        self.cooldown_callback = cooldown_callback
        self.db = db
        self.log = log
        db.execute("CREATE TABLE IF NOT EXISTS cooldown (id INTEGER PRIMARY KEY, until REAL)")
        row = db.execute("SELECT until FROM cooldown WHERE id=1").fetchone()
        self.until = row[0] if row else 0
        self.slots = asyncio.Semaphore(2)
        self.admission = asyncio.Lock()
        if self.until > time.time():
            if self.cooldown_callback:
                self.cooldown_callback(self.until)
            log(f"[TG] 恢复限流等待，剩余 {math.ceil(self.until - time.time())} 秒")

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
                self.log(f"[TG] {type(exc).__name__}，等待 {math.ceil(self.until-time.time())} 秒，恢复后单文件下载 {self.RECOVERY_SECONDS} 秒")
            except (ConnectionError, asyncio.TimeoutError, errors.ServerError) as exc:
                if failures >= 3:
                    raise
                delay = 2 ** failures
                failures += 1
                self.log(f"[TG] {type(exc).__name__}，{delay} 秒后重试 ({failures}/3)")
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


BLOCK_SIZE = 512 * 1024
PREFETCH_MIN = 8 * 1024**2


async def download_blocks(client, document, stream, size, width, progress, policy):
    """Keep a bounded window in flight. Only commit contiguous, verified blocks."""
    async def read(offset):
        await policy.wait()
        async with client.iter_download(document, offset=offset, limit=1,
                                       request_size=BLOCK_SIZE, file_size=size) as iterator:
            try:
                chunk = await iterator.__anext__()
            except StopAsyncIteration:
                chunk = b""
        if len(chunk) != min(BLOCK_SIZE, size - offset):
            raise ConnectionError(f"分块长度异常，偏移 {offset}")
        return chunk

    pending = deque()
    offset = stream.tell()
    try:
        while stream.tell() < size:
            # Another file may have triggered a shared cooldown mid-transfer.
            window = 1 if time.time() < policy.until + policy.RECOVERY_SECONDS else width
            while len(pending) < window and offset < size:
                # Stop issuing new requests when a later block already failed.
                if any(task.done() and task.exception() for task in pending):
                    break
                pending.append(asyncio.create_task(read(offset)))
                offset += BLOCK_SIZE
            block = await pending.popleft()
            stream.write(block)
            await progress(stream.tell(), size)
    finally:
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)


class Downloads:
    """批量和监听共用下载记录。分卷在排队前登记，完成后按组提交。"""

    def __init__(self, client, policy, file_callback, progress, monitoring, task_callback=None, prefetch=True):
        self.prefetch = prefetch
        self.task_callback = task_callback
        self.monitoring = monitoring
        self.client = client
        self.policy = policy
        self.log = policy.log
        self.callback = file_callback
        self.progress = progress
        self.queue = asyncio.Queue(maxsize=32)
        self.groups = {}
        self.active = set()
        self.files = []
        self.count = self.failed = self.skipped = 0
        self.db = policy.db
        self.db.execute("""CREATE TABLE IF NOT EXISTS downloads (
            chat INTEGER, message INTEGER, path TEXT COLLATE NOCASE UNIQUE, family TEXT, complete INTEGER, queued INTEGER,
            PRIMARY KEY(chat, message))""")

        self.db.execute("CREATE INDEX IF NOT EXISTS pending ON downloads(family, complete)")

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
            self.groups[group] = (path, time.monotonic())
        if row and row[1] and not path.is_file():
            with self.db:
                self.db.execute("UPDATE downloads SET complete=0 WHERE chat=? AND message=?", key)
        if row and row[1] and path.is_file():
            if not group:
                self.emit(path)
            else:
                self.update_task(path, "等待同组文件")
            return
        self.update_task(path, "等待下载")
        self.active.add(key)
        return key, path, group, msg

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
                member = volume_member(path.name)
                if not volumes and member[0].endswith("-numbered-archives") and member[2] < 1000:
                    raise ValueError("只有单个编号包")
                paths = volumes.files if volumes else (path,)
                expected = {Path(row[0]) for row in self.db.execute(
                    "SELECT path FROM downloads WHERE family=?", (json.dumps(group),))}
                if set(paths) != expected:
                    raise ValueError("同目录分卷与本次下载记录不一致")
                if not all(p.is_file() for p in paths):
                    raise ValueError("文件尚未就绪")
                self.emit(paths[0], paths)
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
                if not group:
                    self.emit(path)
                else:
                    self.update_task(path, "等待同组文件")
                self.log(f"[TG] 已下载 {path.name}")
            except Exception as exc:
                self.failed += 1
                self.update_task(path, "下载失败")
                self.log(f"[TG] 下载失败 {path.name}，{exc}")
            finally:
                self.active.discard(key)
                if group:
                    self.groups[group] = (path, time.monotonic())
                self.queue.task_done()

    async def fetch(self, key, path, msg):
        from telethon import errors
        path.parent.mkdir(parents=True, exist_ok=True)
        size = getattr(msg.file, "size", 0) or 0

        document_id = getattr(getattr(msg, "document", None), "id", None)
        segmented = (self.prefetch and size >= PREFETCH_MIN and document_id is not None
                     and hasattr(self.client, "iter_download"))
        samples = deque()
        last_update = 0
        started = None

        async def progress(done, total):
            nonlocal last_update
            now = time.monotonic()
            if done == total or now - last_update >= 0.25:
                samples.append((now, done))
                while len(samples) > 2 and samples[1][0] <= now - 4:
                    samples.popleft()
                elapsed = now - samples[0][0]
                status = f"下载中 {done / total:.1%}" if total else "下载中"
                if elapsed >= 0.25:
                    rate = (done - samples[0][1]) / elapsed
                    status += f" · {rate / 1024**2:.2f} MiB/s" if rate >= 1024**2 else f" · {rate / 1024:.0f} KiB/s"
                self.update_task(path, status)
                last_update = now
            if self.progress:
                self.progress(done, total, path.name, self.count)
            await self.policy.wait()

        async def attempt():
            nonlocal segmented, started
            async with self.policy.transfer(size):
                if started is None:
                    started = time.monotonic()
                self.update_task(path, "下载中")
                if segmented:
                    width = 4 if size > self.policy.LARGE_FILE else 2
                    if time.time() < self.policy.until + self.policy.RECOVERY_SECONDS:
                        width = 1
                    self.log(f"[TG] {path.name} · {width} 路分块，从 {stream.tell()} 字节开始")
                    samples.clear()
                    samples.append((time.monotonic(), stream.tell()))
                    try:
                        await download_blocks(self.client, msg.document, stream, size,
                                              width, progress, self.policy)
                    except (errors.FloodWaitError, errors.FloodPremiumWaitError,
                            errors.FileReferenceExpiredError, errors.FilerefUpgradeNeededError,
                            errors.ServerError, ConnectionError, asyncio.TimeoutError):
                        raise
                    except OSError:
                        raise
                    except Exception as exc:
                        # Telethon handles CDN redirects and special media via download_media.
                        self.log(f"[TG] {type(exc).__name__}，改用标准下载 {path.name}")
                        segmented = False
                if not segmented:
                    stream.seek(0)
                    stream.truncate()
                    samples.clear()
                    samples.append((time.monotonic(), 0))
                    await self.client.download_media(msg, file=stream, progress_callback=progress)
                actual = stream.tell()
                if not actual or (size and actual != size):
                    raise ConnectionError(f"文件不完整 {actual}/{size}")

        # Keep the verified prefix across network retries, but never expose a partial file.
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".tg-", suffix=".part", delete=False) as stream:
            temp = Path(stream.name)
            try:
                try:
                    await self.policy.call(attempt)
                except (errors.FileReferenceExpiredError, errors.FilerefUpgradeNeededError):
                    msg = await self.policy.call(lambda: self.client.get_messages(key[0], ids=key[1]))
                    if not msg or getattr(getattr(msg, "document", None), "id", None) != document_id:
                        raise ValueError("原消息已删除或文件已更换")
                    await self.policy.call(attempt)
                stream.close()
                if path.exists():
                    raise FileExistsError(path)
                os.replace(temp, path)
                if size >= PREFETCH_MIN:
                    elapsed = max(time.monotonic() - started, 0.001)
                    self.log(f"[TG] {path.name} · 用时 {elapsed:.1f} 秒，平均 {size / elapsed / 1024**2:.2f} MiB/s")
            finally:
                stream.close()
                temp.unlink(missing_ok=True)


class TGClient:
    """每次操作在工作线程内创建连接，整个操作只使用一个事件循环。"""

    def __init__(self, api_id, api_hash, phone, session_path, log, state_dir=None, cooldown_callback=None,
                 task_callback=None, prefetch=True):
        self.prefetch = prefetch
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
            policy = TransferPolicy(db, self.log, self.cooldown_callback)
            await policy.wait()
            client = self.factory(str(self.session), self.api_id, self.api_hash,
                                  flood_sleep_threshold=0)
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
                batch = Downloads(client, policy, callback, progress, quiet is not None, self.task_callback, self.prefetch)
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
                            if volume_member(path.name):
                                batch.update_task(path, "等待同组文件")
                                batch.groups[input_key(path)] = (path, time.monotonic())
                            else:
                                batch.emit(path)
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
