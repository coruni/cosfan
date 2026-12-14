"""Telegram 文件采集（Telethon）。

输入两种链接：
    - 单条消息：``https://t.me/<频道>/<消息ID>`` 或私有频道 ``https://t.me/c/<ID>/<消息ID>``
      → 下载这条消息里的文件，一个文件算一套。
    - 频道/群组：``https://t.me/<频道>``（不含消息 ID）
      → 遍历消息，把带文件的每条各算一套，展开成「一行一套」。

登录走手机号 + api_id / api_hash，session 落到 ``config/state/telegram``，
登录过一次之后后续任务不再需要验证码。两步验证的密码也支持回调输入。

下载阶段就把文件落到 ``work/download/<作品名>/``，流水线后面的「下载」
阶段看到已在本地便跳过，和本地文件 / 百度分享的流程一致。
"""

from __future__ import annotations

import json
import re
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ..core.config import (
    ARCHIVE_EXTENSIONS,
    ROW_KEY_SEPARATOR,
    STATE_DIR,
    AppSettings,
)
from ..core.natsort import sanitize_filename
from ..core.process import CancelToken, Cancelled, human_size
from ..core.proxy import describe_for_log, proxy_from_settings
from .collector import CollectedItem, PlanCallback, SourceAdapter

#: t.me 链接。私有频道是 /c/<数字>，实体要换成 -100<数字>。
_URL_RE = re.compile(
    r"https?://[^\s<>\"'，。；：！？、（）【】《》「」“”‘’]+", re.I
)
_TG_RE = re.compile(
    r"(?:https?://)?(?:www\.)?t\.me/"
    r"(?:(?P<private>c)/)?"
    r"(?P<entity>[A-Za-z0-9_]+)"
    r"(?:/(?P<msgid>\d+))?",
    re.I,
)

#: 已下载缓存：避免频道重复运行时把同一批文件再拉一遍。
CACHE_FILE = STATE_DIR / "telegram.json"


class TelegramError(RuntimeError):
    """Telegram 链接解析 / 登录 / 下载失败。"""


@dataclass(frozen=True)
class TelegramRef:
    """一个输入链接解析后的目标。"""

    kind: str  # message / channel
    entity: int | str  # 私有频道是 int(-100<id>)，公开频道是 username
    message_id: int = 0
    raw: str = ""
    #: 单条消息的直达链接，用于 on_plan 的 detail_url
    detail_url: str = ""

    @property
    def cache_key(self) -> str:
        return f"{self.entity}:{self.message_id or '*'}"


# --------------------------------------------------------------------------- 纯解析


def extract_link(text: str) -> str:
    """从一段文案里抠出第一个 http(s) 链接。"""
    match = _URL_RE.search((text or "").strip())
    if not match:
        return ""
    return match.group(0).rstrip(".,;:!?，。；：！？）)]}>\"'")


def is_telegram_link(text: str) -> bool:
    """这段内容是不是 t.me 链接（链接在文案里也算）。"""
    return bool(_TG_RE.search(extract_link(text) or (text or "").strip()))


def parse_link(text: str) -> TelegramRef:
    """把用户输入解析成 TelegramRef。

    支持：
        - ``https://t.me/username/123`` / ``t.me/username/123``
        - ``https://t.me/c/1234567890/123``（私有频道）
        - ``https://t.me/username`` / ``https://t.me/c/1234567890``（频道批量）
        - 文案里夹着的链接（取第一个 t.me 链接）
    """
    raw = (text or "").strip()
    if not raw:
        raise TelegramError("链接为空")
    candidate = extract_link(raw) or raw
    match = _TG_RE.search(candidate)
    if not match:
        raise TelegramError(f"不是 Telegram 链接: {raw}")

    private = bool(match.group("private"))
    entity_raw = match.group("entity")
    msgid_raw = match.group("msgid")
    if private:
        if not entity_raw.isdigit():
            raise TelegramError(f"私有频道 ID 应为数字: {entity_raw}")
        entity: int | str = int("-100" + entity_raw)
    else:
        entity = entity_raw

    message_id = int(msgid_raw) if msgid_raw else 0
    kind = "message" if message_id else "channel"
    return TelegramRef(
        kind=kind,
        entity=entity,
        message_id=message_id,
        raw=raw,
        detail_url=match.group(0),
    )


def row_key_of(source: str, message_id: int, index: int) -> str:
    """频道展开后每条文件在表格里的行标识。"""
    return f"{source}{ROW_KEY_SEPARATOR}tg:{message_id}:{index}"


def display_name(source: str) -> str:
    """表格里「来源」列的短名。"""
    ref = parse_link(source)
    if isinstance(ref.entity, int):
        return f"私有频道 {str(ref.entity)[4:]}"
    return f"@{ref.entity}"


# --------------------------------------------------------------------------- 文件名


def _media_filename(message: Any, index: int) -> str:
    """从一条消息的文件里取一个安全的文件名。"""
    file = getattr(message, "file", None)
    name = getattr(file, "name", None) if file is not None else None
    if name:
        cleaned = sanitize_filename(str(name), max_length=120)
        if cleaned:
            return cleaned
    ext = (getattr(file, "ext", "") if file is not None else "") or ""
    text = str(getattr(message, "message", "") or "").strip()
    if text:
        first = sanitize_filename(text.splitlines()[0], max_length=80)
        if first:
            return f"{first}.{ext}" if ext else first
    return f"tg-{getattr(message, 'id', 0)}-{index}.{ext or 'bin'}"


def has_media(message: Any) -> bool:
    """这条消息是否带可下载的文件 / 图片 / 视频。"""
    return getattr(message, "media", None) is not None


def stem_of(filename: str) -> str:
    """作品名 = 去掉扩展名，再收一下长度。"""
    base = Path(filename).stem
    return sanitize_filename(base, max_length=100) or "tg-file"


# --------------------------------------------------------------------------- 状态缓存


class TelegramCache:
    """记录已下载的文件，重复运行同一频道时跳过。"""

    def __init__(self, path: Path | None = None) -> None:
        # 运行时读模块变量，方便测试替换缓存位置
        self.path = Path(path or CACHE_FILE)
        self._data: dict[str, Any] = {"version": 1, "downloaded": {}}
        self.load()

    def load(self) -> None:
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, TypeError):
            return
        if not isinstance(raw, dict):
            return
        downloaded = raw.get("downloaded")
        self._data = {
            "version": 1,
            "downloaded": downloaded if isinstance(downloaded, dict) else {},
        }

    def save(self) -> None:
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            temp = self.path.with_suffix(".json.tmp")
            temp.write_text(
                json.dumps(self._data, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            temp.replace(self.path)
        except OSError:
            pass

    def path_of(self, key: str) -> Path | None:
        value = self._data["downloaded"].get(key)
        if not isinstance(value, dict):
            return None
        path = Path(str(value.get("path") or ""))
        return path if path.exists() else None

    def remember(self, key: str, path: Path, name: str, size: int = 0) -> None:
        self._data["downloaded"][key] = {
            "path": str(path),
            "name": name,
            "size": int(size or 0),
        }
        self.save()


# --------------------------------------------------------------------------- 登录


def make_client(settings: AppSettings, *, session_path: Path | None = None):
    """建一个 Telethon 同步客户端。

    代理从配置里读：socks5/socks4/http 直接给 proxy 元组，
    mtproxy 还要换 connection 类（由 ProxySpec 处理）。
    """
    from telethon.sync import TelegramClient

    api_id_raw = str(getattr(settings, "telegram_api_id", "") or "").strip()
    api_hash = str(getattr(settings, "telegram_api_hash", "") or "").strip()
    if not api_id_raw or not api_hash:
        raise TelegramError("请先在 设置 → Telegram 填写 api_id 与 api_hash")
    try:
        api_id = int(api_id_raw)
    except ValueError as exc:
        raise TelegramError(f"api_id 应为数字: {api_id_raw}") from exc

    session = str(session_path or (STATE_DIR / "telegram"))
    session_path_obj = Path(session)
    session_path_obj.parent.mkdir(parents=True, exist_ok=True)

    kwargs: dict[str, Any] = {}
    spec = proxy_from_settings(settings)
    if spec.enabled:
        kwargs.update(spec.telethon_kwargs())
    return TelegramClient(session, api_id, api_hash, **kwargs)


def ensure_authorized(
    client: Any,
    settings: AppSettings,
    *,
    request_code: Callable[[], str] | None = None,
    request_password: Callable[[], str] | None = None,
    on_log: Callable[[str], None] | None = None,
) -> bool:
    """确保客户端已登录；未登录时走验证码 / 两步验证。"""

    def log(message: str) -> None:
        if on_log is not None:
            on_log(message)

    if client.is_user_authorized():
        return True

    phone = str(getattr(settings, "telegram_phone", "") or "").strip()
    if not phone:
        raise TelegramError("Telegram 尚未登录，请先在 设置 → Telegram 填手机号并登录")

    from telethon import errors

    log(f"Telegram 登录：向 {phone} 发送验证码")
    client.send_code_request(phone)
    code = (request_code or (lambda: _terminal_input("验证码")))()
    if not str(code or "").strip():
        raise TelegramError("未提供验证码，登录取消")
    try:
        client.sign_in(phone=phone, code=str(code).strip())
    except errors.SessionPasswordNeededError:
        password = (request_password or (lambda: _terminal_input("两步验证密码")))()
        if not str(password or "").strip():
            raise TelegramError("未提供两步验证密码，登录取消")
        client.sign_in(password=str(password).strip())
    except errors.PhoneCodeInvalidError as exc:
        raise TelegramError("验证码错误，请重试") from exc
    except errors.PhoneCodeExpiredError as exc:
        raise TelegramError("验证码已过期，请重新登录") from exc

    log("Telegram 登录成功，session 已保存到本地")
    return True


def _terminal_input(label: str) -> str:
    """CLI 场景下的同步输入。"""
    try:
        return input(f"{label}: ").strip()
    except (EOFError, KeyboardInterrupt):
        return ""


# --------------------------------------------------------------------------- 采集器


class TelegramSource(SourceAdapter):
    """Telegram：消息链接 / 频道 → 本地文件目录。"""

    kind = "telegram"
    label = "Telegram 文件"

    def __init__(self, **options: object) -> None:
        super().__init__(**options)
        #: 测试可注入假 client；签名为 (session_path, api_id, api_hash)
        self._client_factory = options.get("client_factory")

    def fetch(
        self,
        sources: list[str],
        *,
        password: str = "",
        cancel: CancelToken | None = None,
        on_log: Callable[[str], None] | None = None,
        on_progress: Callable[[int, str], None] | None = None,
        on_plan: PlanCallback | None = None,
    ) -> list[CollectedItem]:
        settings = self.options.get("settings")
        if not isinstance(settings, AppSettings):
            settings = AppSettings()
        download_dir = Path(str(self.options.get("download_dir") or ".")).expanduser()
        download_dir.mkdir(parents=True, exist_ok=True)
        skip_downloaded = bool(getattr(settings, "telegram_skip_downloaded", True))
        limit = max(1, min(int(getattr(settings, "telegram_channel_limit", 50) or 50), 500))
        request_code = self.options.get("request_code")
        request_password = self.options.get("request_password")
        cache = TelegramCache()

        refs: list[TelegramRef] = []
        for raw in sources:
            text = str(raw or "").strip()
            if not text:
                continue
            if cancel is not None:
                cancel.raise_if_cancelled()
            try:
                refs.append(parse_link(text))
            except TelegramError as exc:
                if on_log:
                    on_log(f"链接无法识别，跳过: {exc}")
                continue

        if not refs:
            return []

        items: list[CollectedItem] = []
        client = self._make_client(settings)
        try:
            client.connect()
            spec = proxy_from_settings(settings)
            if spec.enabled and on_log:
                on_log(
                    f"Telegram 连接：{describe_for_log(spec, getattr(settings, 'proxy_scope', 'telegram'))}"
                )
            ensure_authorized(
                client,
                settings,
                request_code=request_code,
                request_password=request_password,
                on_log=on_log,
            )

            for ref in refs:
                if cancel is not None:
                    cancel.raise_if_cancelled()
                if ref.kind == "message":
                    messages = list(client.get_messages(ref.entity, ids=[ref.message_id]))
                else:
                    if on_log:
                        on_log(f"读取 Telegram 频道 {ref.entity}（最多 {limit} 条消息）")
                    messages = list(client.iter_messages(ref.entity, limit=limit))

                files = [
                    (message, index, _media_filename(message, index))
                    for index, message in enumerate(messages)
                    if has_media(message)
                ]
                if not files:
                    if on_log:
                        on_log(f"没有找到带文件的消息: {ref.raw}")
                    continue

                # 一个频道展开成多条时先发预告，表格立刻「一行一套」
                if on_plan is not None and len(files) > 1:
                    on_plan(
                        ref.raw,
                        [
                            {
                                "key": row_key_of(ref.raw, message.id, index),
                                "name": stem_of(filename),
                                "id": str(message.id),
                                "detail_url": f"https://t.me/c/{str(ref.entity)[4:]}/{message.id}"
                                if isinstance(ref.entity, int)
                                else f"https://t.me/{ref.entity}/{message.id}",
                            }
                            for message, index, filename in files
                        ],
                    )
                    if on_log:
                        on_log(f"频道已列出 {len(files)} 个文件，一行一套")

                total = len(files)
                for position, (message, index, filename) in enumerate(files, start=1):
                    if cancel is not None:
                        cancel.raise_if_cancelled()
                    cache_key = f"{ref.entity}:{message.id}:{index}"
                    name = stem_of(filename)
                    target = download_dir / f"{name}-{message.id}"
                    target.mkdir(parents=True, exist_ok=True)
                    dest = target / filename

                    cached = cache.path_of(cache_key) if skip_downloaded else None
                    if cached is not None:
                        if on_log:
                            on_log(f"已下载，跳过: {cached}")
                    else:
                        try:
                            client.download_media(message, file=str(dest))
                        except Cancelled:
                            raise
                        except Exception as exc:  # noqa: BLE001 - 单文件失败不影响其它
                            if on_log:
                                on_log(f"文件下载失败 {name}: {exc}")
                            cache_key_failed = row_key_of(ref.raw, message.id, index)
                            # 让 runner 的收尾逻辑把这一行标成失败
                            if on_log:
                                on_log(f"  对应行: {cache_key_failed}")
                            if on_progress:
                                on_progress(int(position / total * 100), f"{position}/{total}")
                            continue
                        if not dest.exists() or dest.stat().st_size <= 0:
                            if on_log:
                                on_log(f"文件下载后为空，跳过: {name}")
                            if on_progress:
                                on_progress(int(position / total * 100), f"{position}/{total}")
                            continue
                        cache.remember(cache_key, dest, name, dest.stat().st_size)
                        if on_log:
                            on_log(
                                f"下载完成: {filename} ({human_size(dest.stat().st_size)})"
                            )

                    items.append(
                        CollectedItem(
                            name=name,
                            local_path=self._content_root(target),
                            origin=ref.raw,
                            row_key=row_key_of(ref.raw, message.id, index),
                            meta={
                                "telegram_id": str(message.id),
                                "telegram_entity": str(ref.entity),
                                "source": "telegram",
                            },
                        )
                    )
                    if on_progress:
                        on_progress(int(position / total * 100), f"{position}/{total} 个文件")
        finally:
            try:
                client.disconnect()
            except Exception:  # noqa: BLE001 - 断开失败不影响已下载内容
                pass

        return items

    # ---------------------------------------------------------------- 辅助

    def _make_client(self, settings: AppSettings) -> Any:
        if self._client_factory is not None:
            factory = self._client_factory
            assert callable(factory)
            return factory()
        return make_client(settings)

    @staticmethod
    def _content_root(target: Path) -> Path:
        """目录里只有一个压缩包时直接用它，让流水线去解压。"""
        try:
            children = [p for p in target.iterdir() if p.name != "__MACOSX"]
        except OSError:
            return target
        if len(children) == 1:
            only = children[0]
            if only.is_dir() or only.suffix.lower() in ARCHIVE_EXTENSIONS:
                return only
        return target
