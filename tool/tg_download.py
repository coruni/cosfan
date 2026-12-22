# -*- coding: utf-8 -*-
"""
Telegram 下载封装 (基于 telethon)
=================================

给 pack_tool 提供「从 Telegram 下载文件」的能力:
  - 凭证: api_id + api_hash + 手机号; 首次登录发验证码, 之后复用 session 免登录
  - 链接: 支持频道/对话链接批量下, 也支持单条消息链接
  - 类型过滤: 图片 / 视频 / 压缩包 / 全部
  - 下载到「保存目录/频道名/」下, 完成后把路径交给打包流程

本模块只依赖 telethon (Python315 已装 1.46)。纯解析函数不联网, 便于测试。
"""

import os
import re
from pathlib import Path
if __package__:
    from .archive_volumes import input_key, volume_member
else:
    from archive_volumes import input_key, volume_member

# 默认 session 存放位置(登录态复用)
DEFAULT_SESSION_DIR = Path(__file__).resolve().parent / "bin" / "telethon"

# 文件类型过滤: 扩展名集合
IMG_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".tif", ".tiff", ".heic", ".avif"}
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


class TGClient:
    """封装 telethon 客户端的登录与下载。回调均由调用方提供。"""

    def __init__(self, api_id, api_hash, phone, session_path, log):
        # 必须用同步版: 异步版(telethon.TelegramClient)的 get_entity/connect/
        # download_media 等都是 coroutine, 同步调用会返回未 await 的 coroutine,
        # 导致 "coroutine was never awaited" 且下载根本不执行。sync 版会把这些
        # 方法用 loop.run_until_complete 包成同步调用并返回实际结果。
        from telethon.sync import TelegramClient
        self.phone = (phone or "").strip()
        self.log = log
        self.session_path = str(session_path)
        # 确保 session 父目录存在
        Path(self.session_path).parent.mkdir(parents=True, exist_ok=True)
        try:
            self.api_id = int(api_id)
        except (TypeError, ValueError):
            raise ValueError("api_id 必须是数字")
        self.api_hash = (api_hash or "").strip()
        if not self.api_hash:
            raise ValueError("api_hash 不能为空")
        # flood_sleep_threshold: 让 telethon 自动等待较长的 flood wait, 而不是
        # 一遇限流就抛异常中断整个下载(免费账号下载大文件时常见)。设 5 分钟。
        self.client = TelegramClient(
            self.session_path, self.api_id, self.api_hash,
            flood_sleep_threshold=300,
        )
        self.log(f"[TG] 加密后端: {crypto_backend()}")

    # -- 登录 ---------------------------------------------------------------
    def is_authorized(self):
        """连接并检查是否已授权(session 复用)。返回 bool。"""
        self.client.connect()
        try:
            return self.client.is_user_authorized()
        finally:
            self.client.disconnect()

    def login(self, code_callback, password_callback=None):
        """
        手机号登录。code_callback() -> 验证码字符串。
        两步验证时 password_callback() -> 密码。
        登录成功后 session 自动保存, 下次 is_authorized() 可为 True。
        """
        if not self.phone:
            raise ValueError("手机号不能为空(首次登录需要)")
        self.client.connect()
        if self.client.is_user_authorized():
            self.log("[TG] session 已登录, 无需验证码。")
            return
        sent = self.client.send_code_request(self.phone)
        code = (code_callback() or "").strip()
        if not code:
            raise ValueError("验证码为空")
        try:
            self.client.sign_in(self.phone, code,
                                phone_code_hash=getattr(sent, "phone_code_hash", None))
        except Exception as exc:  # noqa: BLE001
            # 两步验证: 需要密码
            if exc.__class__.__name__ == "SessionPasswordNeededError":
                if not password_callback:
                    raise ValueError("账号开启了两步验证, 需要提供密码回调")
                pwd = (password_callback() or "").strip()
                self.client.sign_in(password=pwd)
            else:
                raise
        self.log("[TG] 登录成功, 已保存 session。")

    # -- 下载 ---------------------------------------------------------------
    def resolve_entity(self, link_info):
        """把 parse_tg_link 的结果解析成 telethon entity。"""
        self.client.connect()
        return self.client.get_entity(link_info["entity"])

    def download(self, links, save_dir, type_filter=None, limit=0,
                 code_callback=None, password_callback=None, progress_callback=None,
                 file_callback=None):
        """
        下载多个链接里的文件。
          links: 链接字符串列表
          save_dir: 保存根目录
          type_filter: None 或扩展名集合(type_allowed)
          limit: 每个链接最多处理多少条消息(0=不限)
          progress_callback(received, total, fname, done_count):
              单文件字节级进度。received/total 为当前文件已收/总字节,
              fname 为当前文件名, done_count 为开始本文件前已完成的文件数。
              total 为 0 表示大小未知。可为 None。
          file_callback(path): 文件完整写入后触发。分卷压缩包会等本批下载结束，
              再按组仅通知一次，避免首卷到达时提前开始解压。
        返回下载到的文件路径列表。
        """
        self.client.connect()
        if not self.client.is_user_authorized():
            if not code_callback:
                raise ValueError("未登录, 需要验证码回调")
            self.login(code_callback, password_callback)
            self.client.connect()

        save_dir = Path(save_dir)
        save_dir.mkdir(parents=True, exist_ok=True)
        downloaded = []
        volume_groups = {}
        # 已完成文件计数(跨链接累加), 供进度回调显示"已下载 N 个"
        done_count = [0]

        # 把 telethon 的 (received, total) 字节回调包装成带文件名/计数的回调。
        # 注意用默认参数锁定当前值, 避免循环变量后期变化导致进度串到别的文件。
        def make_progress(fname):
            if progress_callback is None:
                return None
            def cb(received, total):
                progress_callback(received, total, fname, done_count[0])
            return cb

        for raw_link in links:
            info = parse_tg_link(raw_link)
            entity = self.client.get_entity(info["entity"])
            title = getattr(entity, "title", None) or getattr(entity, "username", None) \
                or getattr(entity, "first_name", None) or str(info["entity"])
            folder = save_dir / safe_dirname(title)
            folder.mkdir(parents=True, exist_ok=True)
            self.log(f"[TG] 开始下载: {title} -> {folder}")

            if info["msg_id"] is not None:
                # 单条消息
                msgs = self.client.get_messages(entity, ids=info["msg_id"])
                if msgs is None:
                    self.log(f"[TG] 消息不存在: {raw_link}")
                    continue
                msgs = [msgs]
            else:
                # 频道批量
                kwargs = {}
                if limit and limit > 0:
                    kwargs["limit"] = limit
                msgs = self.client.iter_messages(entity, **kwargs)

            count = 0
            for msg in msgs:
                # 只下载带文件的消息(图片/文档)
                has_media = getattr(msg, "photo", None) or getattr(msg, "document", None)
                if not has_media:
                    continue
                fname = message_filename(msg)
                # 让 telethon 自己决定扩展名; 类型过滤靠 mime/文件名
                if type_filter is not None:
                    mime = getattr(getattr(msg, "file", None), "mime_type", "") or ""
                    ok = (bool(fname) and type_allowed(fname, type_filter)) or self._mime_allowed(mime, type_filter)
                    if not ok:
                        continue
                path = self._download_one(msg, folder, fname, make_progress(fname))
                if path:
                    path = str(path)
                    downloaded.append(path)
                    member = volume_member(Path(path).name)
                    if member:
                        volume_groups.setdefault(input_key(path), []).append(path)
                    elif file_callback is not None:
                        file_callback(path)
                    count += 1
                    done_count[0] += 1
            self.log(f"[TG] {title} 完成, 下载 {count} 个文件。")

        if file_callback is not None:
            for paths in volume_groups.values():
                # 7-Zip discovers sibling volumes from any member. Notify only
                # after the download loop has finished, when every volume is ready.
                file_callback(paths[0])
        self.client.disconnect()
        return downloaded

    def monitor(self, links, save_dir, type_filter=None, *, stop_event,
                code_callback=None, password_callback=None, file_callback=None,
                volume_quiet_seconds=45):
        """Listen for new channel files and report each completed download.

        Numbered archive sets are held until their names have been quiet for a
        while, so a first volume cannot start extraction while later volumes
        are still being posted. Other files are reported immediately.
        """
        import asyncio
        from telethon import events

        self.client.connect()
        try:
            if not self.client.is_user_authorized():
                if not code_callback:
                    raise ValueError("未登录, 需要验证码回调")
                self.login(code_callback, password_callback)
                self.client.connect()

            entities = []
            for raw_link in links:
                info = parse_tg_link(raw_link)
                entity = self.client.get_entity(info["entity"])
                if entity not in entities:
                    entities.append(entity)
            if not entities:
                raise ValueError("没有可监听的频道")
        except Exception:
            self.client.disconnect()
            raise

        save_dir = Path(save_dir)
        save_dir.mkdir(parents=True, exist_ok=True)
        pending_volumes = {}
        volume_times = {}
        loop = self.client.loop
        semaphore = asyncio.Semaphore(2)

        async def handle_new_message(event):
            message = event.message
            if not (getattr(message, "photo", None) or getattr(message, "document", None)):
                return
            fname = message_filename(message)
            if type_filter is not None:
                mime = getattr(getattr(message, "file", None), "mime_type", "") or ""
                allowed = (bool(fname) and type_allowed(fname, type_filter)) or self._mime_allowed(mime, type_filter)
                if not allowed:
                    return
            chat = event.chat
            title = getattr(chat, "title", None) or getattr(chat, "username", None) or str(event.chat_id)
            folder = save_dir / safe_dirname(title)
            folder.mkdir(parents=True, exist_ok=True)
            async with semaphore:
                path = await self.client.download_media(message, file=str(folder / (fname or "")))
            if not path:
                return
            path = str(path)
            member = volume_member(Path(path).name)
            if member:
                key = input_key(path)
                pending_volumes.setdefault(key, []).append(path)
                volume_times[key] = loop.time()
                self.log(f"[TG监听] 已下载分卷 {Path(path).name}，等待同组文件完成。")
            elif file_callback is not None:
                self.log(f"[TG监听] 新文件已下载: {Path(path).name}")
                file_callback(path)

        async def flush_quiet_volumes():
            while not stop_event.is_set():
                await asyncio.sleep(2)
                now = loop.time()
                ready = [key for key, touched in volume_times.items()
                         if now - touched >= max(5, volume_quiet_seconds)]
                for key in ready:
                    paths = pending_volumes.pop(key, [])
                    volume_times.pop(key, None)
                    if paths and file_callback is not None:
                        self.log(f"[TG监听] 分卷组下载完成: {Path(paths[0]).stem}")
                        file_callback(paths[0])

        self.client.add_event_handler(handle_new_message, events.NewMessage(chats=entities))

        async def stop_when_requested():
            while not stop_event.is_set():
                await asyncio.sleep(0.25)
            await self.client.disconnect()

        stop_task = loop.create_task(stop_when_requested())
        volume_task = loop.create_task(flush_quiet_volumes())
        self.log(f"[TG监听] 正在监听 {len(entities)} 个频道的新文件。")
        try:
            self.client.run_until_disconnected()
        finally:
            stop_task.cancel()
            volume_task.cancel()
            for paths in pending_volumes.values():
                if paths and file_callback is not None:
                    file_callback(paths[0])
            self.client.remove_event_handler(handle_new_message)
            self.client.disconnect()

    def request_monitor_stop(self):
        """Ask the monitor's event loop to disconnect from another thread."""
        import asyncio

        loop = getattr(self.client, "loop", None)
        if loop is None or not loop.is_running():
            return
        asyncio.run_coroutine_threadsafe(self.client.disconnect(), loop)

    def _download_one(self, msg, folder, fname, progress_callback, retries=3):
        """下载单条消息的文件; 处理 flood wait 与文件引用过期, 失败记日志返回 None。"""
        from telethon import errors
        msg_id = getattr(msg, "id", "?")
        for attempt in range(1, retries + 1):
            try:
                path = self.client.download_media(
                    msg, file=str(folder / (fname or "")),
                    progress_callback=progress_callback,
                )
                return path or None
            except errors.FloodWaitError as exc:
                # telethon 对超过阈值的等待会抛这里; 遵守服务端指定秒数后重试
                wait = getattr(exc, "seconds", 0) or 0
                self.log(f"[TG] 遇到限流, 等待 {wait}s 后重试 (消息 {msg_id}) ...")
                if hasattr(exc, "sleep"):
                    exc.sleep()  # telethon 提供的合规等待
                else:
                    import time
                    time.sleep(wait)
            except errors.FileReferenceExpiredError:
                # 文件引用过期: 按消息 ID 重新拉取以刷新 file_reference
                self.log(f"[TG] 文件引用过期, 刷新后重试 (消息 {msg_id}) ...")
                try:
                    fresh = self.client.get_messages(msg.chat_id, ids=int(msg_id))
                    if fresh is None:
                        self.log(f"[TG] 刷新失败, 跳过消息 {msg_id}")
                        return None
                    msg = fresh
                except Exception as exc2:  # noqa: BLE001
                    self.log(f"[TG] 刷新引用失败: {str(exc2)[:100]}")
                    return None
            except Exception as exc:  # noqa: BLE001
                self.log(f"[TG] 下载失败(消息 {msg_id}, 第{attempt}次): {str(exc)[:120]}")
                if attempt >= retries:
                    return None
                import time
                time.sleep(1.5 * attempt)
        self.log(f"[TG] 重试 {retries} 次仍失败, 跳过消息 {msg_id}")
        return None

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
