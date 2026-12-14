"""GalleryEpic 图站采集。

站点本身是 Next.js App Router：详情页 HTML 里嵌着 flight 数据
（``self.__next_f.push([1,"..."])``），作品的原生字段（coser、角色、作品、
图片数量、大小、图片 UUID 列表）都在里面，不需要浏览器也能解析。

下载页是另一回事：链接由客户端在 Cloudflare Turnstile 通过后
``POST /api/downloads`` 获取，返回 TeraBox / PikPak 分享页。
这一步无法用普通 HTTP 请求完成，也不能自动绕过人机验证——
工具用系统默认浏览器打开下载页，用户完成验证、点击网盘按钮后把
链接粘贴回来（GUI 弹窗 / CLI 提示），再交给 TeraBox 下载器。

采集阶段就把文件下载到 ``work/download/<作品名>/``，后续「网盘下载」
阶段看到文件已在本地即可，和百度分享的流程一致。
"""

from __future__ import annotations

import json
import re
import sys
import time
import webbrowser
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import requests

from ..core.config import (
    ARCHIVE_EXTENSIONS,
    ROW_KEY_SEPARATOR,
    STATE_DIR,
    AppSettings,
)
from ..core.natsort import sanitize_filename
from ..core.process import CancelToken, Cancelled, human_size
from ..netdisk.terabox import is_pikpak
from .collector import CollectedItem, PlanCallback, SourceAdapter

#: galleryepic.com 301 到导航页，真实站点在这些域名上
DEFAULT_BASE = "https://galleryepic.xyz"
DEFAULT_LOCALE = "zh"
DEFAULT_HOSTS = ("galleryepic.xyz", "galleryepic.uk", "galleryepic.top", "galleryepic.com")

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)

#: 公开 CDN 的预览图入口（1200×800 AVIF，无需人机验证，但不是网盘原图）
PREVIEW_BASE = "https://static.galleryepic.xyz/image"

#: 详情页 / 下载页 / coser 页 / 列表页
_DETAIL_RE = re.compile(r"/(?:download/)?cosplay/(\d+)")
_COSER_RE = re.compile(r"/coser/(\d+)(?:/(\d+))?")
_LIST_RE = re.compile(r"/cosplays(?:/(\d+))?")
_LOCALE_RE = re.compile(r"^/([a-z]{2})(?=/|$)")
_FLIGHT_RE = re.compile(
    r'self\.__next_f\.push\(\[1,\s*("(?:[^"\\]|\\.)*")\s*\]\)', re.S
)
_IMAGE_ID_RE = re.compile(r"/cosplay/(\d+)")

#: 展开列表时的硬上限，防止把配置写成 0 后无限翻页
MAX_PAGE_HARD_CAP = 200
MAX_ITEM_HARD_CAP = 1000

#: 「不用填 ID」的占位来源：从网站最新列表开始采集。
#: 界面上留空一行等价于填这个；命令行也可以直接写 auto。
AUTO_SOURCE = "auto"
AUTO_TOKENS = {"auto", "latest", "最新", "全部", "all"}


class GalleryEpicError(RuntimeError):
    """图站解析或请求失败。"""


@dataclass(frozen=True)
class SourceRef:
    """一个输入源解析后的目标。"""

    kind: str  # detail / coser / list
    cosplay_id: int = 0
    coser_id: int = 0
    page: int = 1
    locale: str = DEFAULT_LOCALE
    base_url: str = DEFAULT_BASE
    list_url: str = ""
    #: 由「留空 / auto」推出来的：从网站最新列表开始，不需要用户给 ID
    latest: bool = False

    @property
    def detail_url(self) -> str:
        return f"{self.base_url}/{self.locale}/cosplay/{self.cosplay_id}"

    @property
    def download_url(self) -> str:
        return f"{self.base_url}/{self.locale}/download/cosplay/{self.cosplay_id}"


# --------------------------------------------------------------------------- 纯解析


def _is_site_host(host: str) -> bool:
    """接受 galleryepic.com / *galleryepic.xyz 这类站点域名。"""
    labels = (host or "").lower().split(".")
    if len(labels) < 2:
        return False
    root = ".".join(labels[-2:])
    return root in DEFAULT_HOSTS or root.startswith("galleryepic.")


def is_galleryepic_url(link: str) -> bool:
    """判断是不是图站自己的链接（用来拦截「误把下载页当网盘链接」）。"""
    try:
        host = (
            urlsplit(link if "://" in link else "https://" + link).hostname or ""
        ).lower()
    except ValueError:
        return False
    return _is_site_host(host)


def parse_source(
    text: str,
    *,
    base_url: str = DEFAULT_BASE,
    default_locale: str = DEFAULT_LOCALE,
) -> SourceRef:
    """把用户输入解析成 SourceRef。

    支持：
        - 留空 / auto / 最新：从网站最新列表开始（不需要任何 ID）
        - 裸数字 ID
        - /cosplay/<id>、/download/cosplay/<id>
        - /coser/<id>[/<page>]
        - /cosplays[/<page>]
    域名可以是任意 galleryepic.*；实际请求统一走 base_url，
    避免 galleryepic.com 这种导航页域名把路径吃掉。
    """
    raw = (text or "").strip()
    if not raw or raw.lower() in AUTO_TOKENS:
        return SourceRef(
            kind="list",
            page=1,
            locale=default_locale,
            base_url=base_url,
            list_url=f"{base_url}/{default_locale}/cosplays/1",
            latest=True,
        )
    if raw.isdigit():
        return SourceRef(
            kind="detail",
            cosplay_id=int(raw),
            locale=default_locale,
            base_url=base_url,
        )

    if raw.startswith("/"):
        candidate = base_url.rstrip("/") + raw
    elif "://" in raw:
        candidate = raw
    else:
        candidate = "https://" + raw
    parts = urlsplit(candidate)
    host = (parts.hostname or "").lower()
    if host and not _is_site_host(host):
        raise GalleryEpicError(f"不是 GalleryEpic 链接: {raw}")

    path = parts.path or "/"
    locale = default_locale
    match = _LOCALE_RE.match(path)
    if match:
        locale = match.group(1)
        path = path[match.end() :] or "/"

    if (match := _DETAIL_RE.search(path)):
        return SourceRef(
            kind="detail",
            cosplay_id=int(match.group(1)),
            locale=locale,
            base_url=base_url,
        )

    if (match := _COSER_RE.search(path)):
        page = int(match.group(2) or 1)
        coser_id = int(match.group(1))
        return SourceRef(
            kind="coser",
            coser_id=coser_id,
            page=max(1, page),
            locale=locale,
            base_url=base_url,
            list_url=f"{base_url}/{locale}/coser/{coser_id}/{max(1, page)}",
        )

    if (match := _LIST_RE.search(path)):
        page = int(match.group(1) or 1)
        return SourceRef(
            kind="list",
            page=max(1, page),
            locale=locale,
            base_url=base_url,
            list_url=f"{base_url}/{locale}/cosplays/{max(1, page)}",
        )

    raise GalleryEpicError(
        f"无法识别的 GalleryEpic 链接: {raw}（支持详情页、coser 页、列表页或数字 ID）"
    )


_URL_RE = re.compile(
    r"https?://[^\s<>\"'，。；：！？、（）【】《》「」“”‘’]+", re.I
)
_BARE_NETDISK_RE = re.compile(
    r"(?:www\.)?(?:terabox|1024tera|1024terabox|4funbox|mirrobox|nephobox|"
    r"freeterabox|teraboxapp|mypikpak|pikpak)[A-Za-z0-9.-]*/"
    r"[^\s<>\"'，。；：！？、（）【】《》「」“”‘’]+",
    re.I,
)
_PASTED_PWD_RE = re.compile(r"(?:提取码|密码|pwd|password)\s*[:：=]?\s*([A-Za-z0-9]{3,12})", re.I)


def import_links_text(text: str) -> dict[int, str]:
    """解析「作品 ID + 网盘链接」行，返回 ``{id: link}``。

    每行格式：``<cosplay_id> <分享链接或整段分享文案>``，逗号/空白分隔；
    空行与 ``#`` 开头的注释忽略。
    """
    mapping: dict[int, str] = {}
    for line in (text or "").splitlines():
        raw = line.strip()
        if not raw or raw.startswith("#"):
            continue
        match = re.match(r"^(\d+)[\s,，\t]+(.+)$", raw)
        if not match:
            continue
        link = extract_link(match.group(2))
        if link:
            mapping[int(match.group(1))] = link
    return mapping


def import_links_file(path: Path) -> int:
    """把链接文件导入图站链接缓存，返回成功导入的条数。"""
    raw = Path(path).read_text(encoding="utf-8")
    mapping = import_links_text(raw)
    cache = GalleryEpicCache(STATE_DIR / "galleryepic.json")
    for cosplay_id, link in mapping.items():
        platform = "pikpak" if is_pikpak(link) else "terabox"
        cache.set_link(cosplay_id, link, platform)
    return len(mapping)


def extract_link(text: str) -> str:
    """从用户粘贴的内容里抠出网盘链接。

    支持整段分享文案：会取第一个 http(s) 链接；如果文案里还有
    「提取码: xxxx」且链接本身没带 pwd，就补到查询串里。
    """
    raw = (text or "").strip()
    if not raw:
        return ""
    match = _URL_RE.search(raw)
    if match:
        link = match.group(0).rstrip(".,;:!?，。；：！？）)]}>\"'")
    else:
        match = _BARE_NETDISK_RE.search(raw)
        if not match:
            return ""
        link = "https://" + match.group(0).lstrip("/").rstrip(".,;:!?，。；：！？）)]}>\"'")

    if "pwd=" not in link.lower() and "password=" not in link.lower():
        pwd_match = _PASTED_PWD_RE.search(raw)
        if pwd_match:
            separator = "&" if "?" in link else "?"
            link = f"{link}{separator}pwd={pwd_match.group(1)}"
    return link


def parse_flight(html: str) -> str:
    """拼接 Next.js flight 数据；坏段跳过，不因为一个片段整体失败。"""
    chunks: list[str] = []
    for match in _FLIGHT_RE.finditer(html or ""):
        try:
            chunk = json.loads(match.group(1))
        except json.JSONDecodeError:
            continue
        if isinstance(chunk, str):
            chunks.append(chunk)
    return "".join(chunks)


def _walk_back_objects(text: str, marker: str, *, limit: int = 64) -> Iterable[dict[str, Any]]:
    """从 marker 出现的位置向前找候选 JSON 对象。"""
    decoder = json.JSONDecoder()
    seen: set[int] = set()
    for match in re.finditer(re.escape(marker), text):
        start = text.rfind("{", 0, match.start())
        tries = 0
        while start != -1 and tries < limit:
            if start not in seen:
                seen.add(start)
                try:
                    obj, _end = decoder.raw_decode(text, start)
                except json.JSONDecodeError:
                    pass
                else:
                    if isinstance(obj, dict):
                        yield obj
            start = text.rfind("{", 0, start)
            tries += 1


def extract_cosplay(html: str, expected_id: int | None = None) -> dict[str, Any]:
    """从详情页 HTML 里取出作品对象。

    ``expected_id`` 用来避免解析到推荐位里的其它作品——同一页 flight 数据
    里可能同时出现多套 cosplay。
    """
    flight = parse_flight(html)
    text = flight or (html or "")
    if not text:
        raise GalleryEpicError("详情页为空")

    markers = ('"charactersAndCosers"', '"images"')
    for marker in markers:
        for obj in _walk_back_objects(text, marker):
            if "images" not in obj or "charactersAndCosers" not in obj:
                continue
            if expected_id is not None and int(obj.get("id") or 0) != expected_id:
                continue
            return obj
    raise GalleryEpicError("无法解析作品数据，站点结构可能已变化")


def extract_cosplay_ids(html: str) -> list[int]:
    """提取页面里的作品 ID，保留出现顺序并去重。"""
    ids: list[int] = []
    seen: set[int] = set()
    for match in _IMAGE_ID_RE.finditer(html or ""):
        value = int(match.group(1))
        if value not in seen:
            seen.add(value)
            ids.append(value)
    return ids


def max_page_of(html: str, pattern: str, current: int = 1) -> int:
    """从分页链接里找最大页码；找不到就当只有当前页。"""
    pages = [int(value) for value in re.findall(pattern, html or "")]
    return max(pages, default=current)


def _first_text(*values: Any) -> str:
    for value in values:
        text = str(value or "").strip()
        if text:
            return text
    return ""


def _unique(values: Iterable[str]) -> list[str]:
    result: list[str] = []
    seen: set[str] = set()
    for value in values:
        text = str(value or "").strip()
        if text and text not in seen:
            seen.add(text)
            result.append(text)
    return result


def names_of(cosplay: dict[str, Any]) -> tuple[str, str, str]:
    """返回 (coser, 作品, 角色)，中文优先、英文兜底。"""
    cast = [
        entry
        for entry in (cosplay.get("charactersAndCosers") or [])
        if isinstance(entry, dict)
    ]
    cosers: list[str] = []
    works: list[str] = []
    characters: list[str] = []
    for entry in cast:
        coser = entry.get("coser") or {}
        character = entry.get("character") or {}
        parody = character.get("parody") or {}
        cosers.append(_first_text(coser.get("name"), coser.get("nameEnglish")))
        works.append(
            _first_text(parody.get("parody"), parody.get("parodyEnglish"))
        )
        characters.append(
            _first_text(
                character.get("character"), character.get("characterEnglish")
            )
        )
    return (
        "、".join(_unique(cosers)),
        "、".join(_unique(works)),
        "、".join(_unique(characters)),
    )


def _is_challenge(response: "requests.Response") -> bool:
    """这个响应是不是 Cloudflare 的验证页（而不是真正的正文）。"""
    from . import cdp

    content_type = (response.headers.get("content-type") or "").lower()
    if content_type and "html" not in content_type:
        return False
    try:
        body = response.content[:4000].decode("utf-8", "ignore")
    except Exception:  # noqa: BLE001
        return False
    return cdp.is_challenge_response(response.status_code, body)


def _parse_cookie_header(raw: str) -> dict[str, str]:
    """把浏览器里复制的 `a=1; b=2` 解析成字典。"""
    jar: dict[str, str] = {}
    for part in str(raw or "").replace("\n", ";").split(";"):
        chunk = part.strip()
        if not chunk or "=" not in chunk:
            continue
        name, _, value = chunk.partition("=")
        name = name.strip()
        if name:
            jar[name] = value.strip().strip('"')
    return jar


def detail_url_of(base_url: str, locale: str, cosplay_id: int) -> str:
    """作品详情页地址。"""
    return f"{base_url}/{locale}/cosplay/{cosplay_id}"


def row_key_of(source: str, cosplay_id: int) -> str:
    """一行来源展开成多条时，每套作品在界面表格里的行标识。

    只用于事件路由，不用于显示（表格里显示的是作品名）。
    """
    return f"{source}{ROW_KEY_SEPARATOR}{cosplay_id}"


def build_display_name(cosplay: dict[str, Any]) -> str:
    """生成 ``[coser] 作品 - 角色 [35P]`` 形式的作品名。"""
    coser, work, character = names_of(cosplay)
    coser = sanitize_filename(coser, max_length=60) if coser else ""
    work = sanitize_filename(work, max_length=60) if work else ""
    character = sanitize_filename(character, max_length=60) if character else ""

    photo = 0
    try:
        photo = int(cosplay.get("photo") or 0)
    except (TypeError, ValueError):
        photo = 0
    photo = photo or len(cosplay.get("images") or [])

    parts: list[str] = []
    if coser:
        parts.append(f"[{coser}]")
    if work and character:
        parts.append(f"{work} - {character}")
    elif work:
        parts.append(work)
    elif character:
        parts.append(character)
    if photo:
        parts.append(f"[{photo}P]")

    name = " ".join(parts) or f"galleryepic {cosplay.get('id') or ''}".strip()
    return sanitize_filename(name, max_length=150)


def item_meta(
    cosplay: dict[str, Any],
    *,
    detail_url: str,
    download_url: str = "",
    platform: str = "terabox",
) -> dict[str, str]:
    """转成 CollectedItem.meta；coser/作品/角色会被 runner 合并进文章资料。"""
    coser, work, character = names_of(cosplay)
    try:
        photo = int(cosplay.get("photo") or 0)
    except (TypeError, ValueError):
        photo = 0
    try:
        size_mb = int(cosplay.get("size") or 0)
    except (TypeError, ValueError):
        size_mb = 0
    return {
        "coser": coser,
        "work": work,
        "character": character,
        "gallery_id": str(cosplay.get("id") or ""),
        "detail_url": detail_url,
        "download_url": download_url,
        "platform": platform,
        "photo": str(photo),
        "size_mb": str(size_mb),
    }


# --------------------------------------------------------------------------- 状态缓存


class GalleryEpicCache:
    """链接缓存 + 已下载清单。

    链接是 TeraBox 分享页，重复解析没有意义；已下载清单用来跳过
    第二次运行时的大文件下载。两份数据放同一个 JSON，原子写入。
    """

    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self._data: dict[str, Any] = {"version": 1, "links": {}, "downloads": {}}
        self.load()

    def load(self) -> None:
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, TypeError):
            return
        if not isinstance(raw, dict):
            return
        links = raw.get("links")
        downloads = raw.get("downloads")
        self._data = {
            "version": 1,
            "links": links if isinstance(links, dict) else {},
            "downloads": downloads if isinstance(downloads, dict) else {},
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

    # ---------------------------------------------------------------- 链接

    def link(self, cosplay_id: int, max_age_hours: int) -> str:
        entry = self._data["links"].get(str(cosplay_id))
        if not isinstance(entry, dict):
            return ""
        try:
            saved_at = float(entry.get("saved_at") or 0)
        except (TypeError, ValueError):
            return ""
        if max_age_hours > 0 and time.time() - saved_at > max_age_hours * 3600:
            return ""
        url = str(entry.get("url") or "")
        return url if url.startswith("http") else ""

    def set_link(self, cosplay_id: int, url: str, platform: str) -> None:
        self._data["links"][str(cosplay_id)] = {
            "url": url,
            "platform": platform,
            "saved_at": time.time(),
        }
        self.save()

    def drop_link(self, cosplay_id: int) -> None:
        if self._data["links"].pop(str(cosplay_id), None) is not None:
            self.save()

    # ---------------------------------------------------------------- 下载

    def download(self, cosplay_id: int) -> dict[str, Any]:
        entry = self._data["downloads"].get(str(cosplay_id))
        return entry if isinstance(entry, dict) else {}

    def set_download(
        self, cosplay_id: int, path: Path, name: str, files: int, *, mode: str = "link"
    ) -> None:
        self._data["downloads"][str(cosplay_id)] = {
            "path": str(path),
            "name": name,
            "files": files,
            "mode": mode,
            "saved_at": time.time(),
        }
        self.save()


# --------------------------------------------------------------------------- 采集器


class GalleryEpicSource(SourceAdapter):
    """GalleryEpic 图站：详情 / coser / 列表 → 本地目录或压缩包。"""

    kind = "galleryepic"
    label = "GalleryEpic 图站"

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
        base_url = (settings.galleryepic_base_url or DEFAULT_BASE).rstrip("/")
        locale = (settings.galleryepic_locale or DEFAULT_LOCALE).strip() or DEFAULT_LOCALE
        max_pages = max(0, int(settings.galleryepic_max_pages))
        max_items = max(0, int(settings.galleryepic_max_items))
        max_age = max(0, int(settings.galleryepic_link_cache_hours))
        # reverse  先按网站顺序（新→旧）圈定范围，再反过来（旧→新）采集与发布
        # oldest   从最大页数开始往前翻，天然 旧→新，适合把全站补齐
        # forward  完全按网站顺序（新→旧）
        order = str(getattr(settings, "galleryepic_order", "reverse") or "").strip().lower()
        if order not in {"reverse", "oldest", "forward"}:
            order = "reverse"
        download_mode = str(
            getattr(settings, "galleryepic_download_mode", "auto") or "auto"
        ).strip().lower()
        if download_mode not in {"auto", "link", "cdn"}:
            download_mode = "auto"

        cache = GalleryEpicCache(STATE_DIR / "galleryepic.json")
        session = requests.Session()
        session.headers.update(
            {
                "User-Agent": USER_AGENT,
                "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.6",
            }
        )
        #: 手动配置里带的站点 Cookie（含 cf_clearance）先注入，
        #: 这样压根不会触发浏览器验证这一步
        manual_cookie = str(getattr(settings, "galleryepic_cookie", "") or "").strip()
        if manual_cookie:
            try:
                session.cookies.update(_parse_cookie_header(manual_cookie))
            except Exception:  # noqa: BLE001 - 格式不对就让验证兜底
                pass
        #: CDP 取到的 (UA, cookie) 只在本次任务里复用
        self._clearance_ua = ""
        self._cdp_tried = False
        self._settings = settings
        self._cancel = cancel
        self._on_log = on_log

        # 由 CLI / GUI 注入的「打开系统浏览器并让用户粘贴链接」回调
        request_link = self.options.get("request_link")
        interactive_opt = self.options.get("interactive")
        if interactive_opt is None:
            interactive = request_link is not None or sys.stdin.isatty()
        else:
            interactive = bool(interactive_opt)
        downloader = None
        items: list[CollectedItem] = []
        seen_ids: set[int] = set()
        used_names: set[str] = set()

        def log(message: str) -> None:
            if on_log is not None:
                on_log(message)

        def progress(percent: int, detail: str = "") -> None:
            if on_progress is not None:
                on_progress(percent, detail)

        def get_downloader():
            nonlocal downloader
            if downloader is None:
                from ..netdisk.terabox import TeraBoxDownloader

                downloader = TeraBoxDownloader(
                    settings.galleryepic_terabox_cookie,
                    retries=max(1, int(settings.download_retries)),
                    on_log=on_log,
                )
            return downloader

        try:
            # 一行都不填 = 从网站最新列表开始，用户不需要知道任何 ID
            requested = [str(raw or "").strip() for raw in sources]
            requested = [text for text in requested if text] or [AUTO_SOURCE]
            if requested == [AUTO_SOURCE]:
                log("未指定作品，直接从图站最新列表开始采集")

            for raw in requested:
                text = raw
                if cancel is not None:
                    cancel.raise_if_cancelled()

                log(f"解析图站输入: {text}")
                try:
                    ref = parse_source(text, base_url=base_url, default_locale=locale)
                    ids = self._expand(
                        ref, session, cancel=cancel, on_log=on_log,
                        max_pages=max_pages, max_items=max_items, order=order,
                    )
                except GalleryEpicError as exc:
                    log(f"图站输入无效: {exc}")
                    continue

                if not ids:
                    log(
                        "没有找到可采集的作品（列表页可能被人机验证拦住，"
                        "或该页确实为空；验证入口在 设置 → 图站）"
                    )
                    continue

                total = len(ids)
                # 一个来源展开成多套时，先把清单交给界面：表格立刻从
                # 「一行来源」变成「一套一行」，用户随时看得到总数与逐条状态。
                if on_plan is not None and total > 1:
                    on_plan(
                        text,
                        [
                            {
                                "key": row_key_of(text, cosplay_id),
                                "name": f"作品 #{cosplay_id}",
                                "id": str(cosplay_id),
                                "detail_url": detail_url_of(ref.base_url, ref.locale, cosplay_id),
                            }
                            for cosplay_id in ids
                        ],
                    )
                    log(f"本次共 {total} 套，已按顺序列入表格")

                for position, cosplay_id in enumerate(ids, start=1):
                    if cancel is not None:
                        cancel.raise_if_cancelled()
                    if cosplay_id in seen_ids:
                        log(f"作品 #{cosplay_id} 已在本次任务中，跳过重复")
                        continue
                    seen_ids.add(cosplay_id)

                    try:
                        item = self._collect_one(
                            cosplay_id,
                            raw=text,
                            ref=ref,
                            download_dir=download_dir,
                            cache=cache,
                            session=session,
                            cancel=cancel,
                            on_log=log,
                            on_progress=progress,
                            request_link=request_link,
                            get_downloader=get_downloader,
                            reuse_link=bool(settings.galleryepic_reuse_link_cache),
                            link_max_age=max_age,
                            skip_downloaded=bool(settings.galleryepic_skip_downloaded),
                            used_names=used_names,
                            download_mode=download_mode,
                            interactive=interactive,
                        )
                    except Cancelled:
                        raise
                    except Exception as exc:  # noqa: BLE001 - 单项失败不影响其它项
                        log(f"作品 #{cosplay_id} 采集失败: {exc}")
                        progress(int(position / max(1, total) * 100), f"{position}/{total}")
                        continue

                    if item is not None:
                        items.append(item)
                    progress(int(position / max(1, total) * 100), f"{position}/{total} 套")
        finally:
            if downloader is not None:
                downloader.close()
            session.close()

        return items

    # ---------------------------------------------------------------- 展开

    def _expand(
        self,
        ref: SourceRef,
        session: requests.Session,
        *,
        cancel: CancelToken | None,
        on_log: Callable[[str], None] | None,
        max_pages: int,
        max_items: int,
        order: str = "reverse",
    ) -> list[int]:
        """把来源展开成按采集顺序排好的作品 ID 列表。

        三种顺序（设置页「采集与发布顺序」）：

        reverse（默认）
            从第 1 页（最新）往后翻，`最多套数` 截掉的是更早的作品，
            拿到「最近 N 套」；翻完整体反转 → 旧→新 采集发布。
            发布是后写生效，最新的一套必须最后写。

        oldest（从最大页数开始）
            先探到末页，从末页逐页往前翻、页内也倒着取 → 天然 旧→新。
            适合「把整个站补全」：从头开始，不受「最近 N 套」限制。

        forward
            完全按网站顺序（新→旧），最新的一套先处理。

        翻页方向与最终顺序是两件事：reverse / forward 都是「第 1 页在前」
        翻，只有终序不同；oldest 连翻页方向也倒过来。
        """

        def log(message: str) -> None:
            if on_log is not None:
                on_log(message)

        if ref.kind == "detail":
            return [ref.cosplay_id]

        if ref.kind == "coser":
            route_pattern = rf"/coser/{ref.coser_id}/(\d+)"
        elif ref.kind == "list":
            route_pattern = r"/cosplays/(\d+)"
        else:
            return []

        def page_url(number: int) -> str:
            if ref.kind == "coser":
                return f"{ref.base_url}/{ref.locale}/coser/{ref.coser_id}/{number}"
            return f"{ref.base_url}/{ref.locale}/cosplays/{number}"

        page_cap = max_pages or MAX_PAGE_HARD_CAP
        page_cap = min(page_cap, MAX_PAGE_HARD_CAP)
        item_cap = max_items or MAX_ITEM_HARD_CAP
        item_cap = min(item_cap, MAX_ITEM_HARD_CAP)

        start = max(1, ref.page)
        if order == "oldest":
            return self._expand_from_last(
                ref,
                session,
                route_pattern=route_pattern,
                page_url=page_url,
                start=start,
                page_cap=page_cap,
                item_cap=item_cap,
                cancel=cancel,
                log=log,
            )

        ids: list[int] = []
        seen: set[int] = set()
        page = start
        last_page = page
        for _ in range(page_cap):
            if cancel is not None:
                cancel.raise_if_cancelled()
            if page > last_page:
                break

            url = page_url(page)
            log(f"读取图站第 {page} 页: {url}")
            html = self._get(session, url, cancel=cancel)
            page_ids = extract_cosplay_ids(html)
            if not page_ids:
                log(f"第 {page} 页没有作品，停止翻页")
                break

            last_page = max_page_of(html, route_pattern, page)
            for value in page_ids:
                if value in seen:
                    continue
                seen.add(value)
                ids.append(value)
                if len(ids) >= item_cap:
                    break

            log(f"第 {page}/{last_page} 页：{len(page_ids)} 套")
            if len(ids) >= item_cap:
                log(f"已到上限 {item_cap} 套，停止展开")
                break
            page += 1

        if order == "forward":
            if len(ids) > 1:
                log(f"正序采集：按新→旧 排列 {len(ids)} 套，最新的一套先发布")
            return ids

        if len(ids) > 1:
            ids.reverse()
            log(f"倒序采集：按旧→新 排列 {len(ids)} 套，最新的一套最后发布")
        return ids

    def _expand_from_last(
        self,
        ref: SourceRef,
        session: requests.Session,
        *,
        route_pattern: str,
        page_url: Callable[[int], str],
        start: int,
        page_cap: int,
        item_cap: int,
        cancel: CancelToken | None,
        log: Callable[[str], None],
    ) -> list[int]:
        """从最大页数开始，逐页往前翻。

        第 1 页只用来探末页；接着从末页（最老）往回走，页内也从后往前取，
        结果天然是 旧→新，不用再反转。`最多套数` 截掉的是最新的那几套，
        与 reverse 正好相反——那个要「最近 N 套」，这个要「从最早开始补」。
        """
        first_url = page_url(start)
        log(f"读取图站第 {start} 页探测总页数: {first_url}")
        first_html = self._get(session, first_url, cancel=cancel)
        first_ids = extract_cosplay_ids(first_html)
        if not first_ids:
            log(f"第 {start} 页没有作品，停止展开")
            return []

        last_page = max_page_of(first_html, route_pattern, start)
        pages = [number for number in range(last_page, start - 1, -1)][:page_cap]
        log(f"共 {last_page} 页：从第 {pages[0]} 页（最旧）开始往前翻，共 {len(pages)} 页")

        cache: dict[int, list[int]] = {start: first_ids}
        ids: list[int] = []
        seen: set[int] = set()
        for position, page in enumerate(pages, start=1):
            if cancel is not None:
                cancel.raise_if_cancelled()
            if page in cache:
                page_ids = cache[page]
            else:
                url = page_url(page)
                log(f"读取图站第 {page} 页: {url}")
                html = self._get(session, url, cancel=cancel)
                page_ids = extract_cosplay_ids(html)
                if not page_ids:
                    log(f"第 {page} 页没有作品，跳过")
                    continue
                cache[page] = page_ids

            # 页内也是新→旧排列，倒着取才是「从最老的开始」
            for value in reversed(page_ids):
                if value in seen:
                    continue
                seen.add(value)
                ids.append(value)
                if len(ids) >= item_cap:
                    break

            log(f"第 {page} 页（{position}/{len(pages)}）：{len(page_ids)} 套")
            if len(ids) >= item_cap:
                log(f"已到上限 {item_cap} 套，停止展开")
                break

        if len(ids) > 1:
            log(f"从最大页数开始：按旧→新 排好 {len(ids)} 套，最新的一套最后发布")
        return ids

    # ---------------------------------------------------------------- 单套

    def _collect_one(
        self,
        cosplay_id: int,
        *,
        raw: str,
        ref: SourceRef,
        download_dir: Path,
        cache: GalleryEpicCache,
        session: requests.Session,
        cancel: CancelToken | None,
        on_log: Callable[[str], None],
        on_progress: Callable[[int, str], None],
        request_link: Callable[..., str] | None,
        get_downloader: Callable[[], Any],
        reuse_link: bool,
        link_max_age: int,
        skip_downloaded: bool,
        used_names: set[str],
        download_mode: str = "auto",
        interactive: bool = True,
    ) -> CollectedItem | None:
        detail_url = detail_url_of(ref.base_url, ref.locale, cosplay_id)
        download_url = f"{ref.base_url}/{ref.locale}/download/cosplay/{cosplay_id}"

        on_log(f"读取作品详情: {detail_url}")
        html = self._get(session, detail_url, cancel=cancel)
        cosplay = extract_cosplay(html, expected_id=cosplay_id)

        name = build_display_name(cosplay)
        if name in used_names:
            name = sanitize_filename(f"{name} [{cosplay_id}]", max_length=150)
        used_names.add(name)

        target = download_dir / name
        cached_link = cache.link(cosplay_id, link_max_age) if reuse_link else ""

        # 决定这一套怎么拿内容：cdn = 免验证预览图，link = 网盘原图
        if download_mode == "cdn":
            plan = "cdn"
        elif download_mode == "link":
            plan = "link"
        elif cached_link:
            plan = "link"
        else:
            plan = "link" if interactive else "cdn"

        cached_download = cache.download(cosplay_id)
        if skip_downloaded and cached_download:
            cached_path = Path(str(cached_download.get("path") or ""))
            previous_mode = str(cached_download.get("mode") or "")
            # 之前只下了预览图、这次要网盘原图时不能跳过
            can_skip = not (previous_mode == "cdn" and plan == "link")
            if can_skip and cached_path.exists() and self._inside(cached_path, download_dir):
                on_log(f"已下载，跳过: {cached_path}")
                return CollectedItem(
                    name=name,
                    local_path=self._content_root(cached_path),
                    origin=raw,
                    row_key=row_key_of(raw, cosplay_id),
                    meta=item_meta(
                        cosplay, detail_url=detail_url, download_url=download_url
                    ),
                )

        if plan == "cdn":
            return self._collect_previews(
                cosplay_id,
                raw=raw,
                detail_url=detail_url,
                download_url=download_url,
                cosplay=cosplay,
                name=name,
                target=target,
                cache=cache,
                session=session,
                cancel=cancel,
                on_log=on_log,
                on_progress=on_progress,
            )

        link = cached_link
        used_cached_link = False
        if link:
            used_cached_link = True
            on_log(f"使用缓存链接: {link}")
        elif not interactive and not request_link:
            on_log(
                "无人值守且没有缓存的网盘链接；"
                "请预先写入 config/state/galleryepic.json，或把下载方式设为 cdn"
            )
            return None

        if not link:
            link = self._ask_link(
                cosplay_id,
                download_url,
                request_link=request_link,
                cancel=cancel,
                on_log=on_log,
            )
            if not link:
                if download_mode == "auto" and not interactive:
                    on_log("没有可用的网盘链接，改为下载 CDN 预览图")
                    return self._collect_previews(
                        cosplay_id,
                        raw=raw,
                        detail_url=detail_url,
                        download_url=download_url,
                        cosplay=cosplay,
                        name=name,
                        target=target,
                        cache=cache,
                        session=session,
                        cancel=cancel,
                        on_log=on_log,
                        on_progress=on_progress,
                    )
                on_log("未获取到下载链接，跳过该作品")
                return None
            platform = "pikpak" if is_pikpak(link) else "terabox"
            cache.set_link(cosplay_id, link, platform)
            on_log(f"已记录下载链接（{platform}）")

        if is_pikpak(link):
            on_log(f"作品 #{cosplay_id} 的下载链接在 PikPak，暂不支持自动下载: {link}")
            return None

        downloader = get_downloader()
        on_log(f"开始下载作品 #{cosplay_id}: {name}")
        report = downloader.download(
            link,
            target,
            cancel=cancel,
            on_progress=on_progress,
            on_log=on_log,
        )

        if not report.ok and used_cached_link:
            # 缓存的分享链接可能已失效：清掉后重新问一次；无人值守时退回预览图
            on_log(f"缓存链接下载失败，重新获取: {report.message}")
            cache.drop_link(cosplay_id)
            if interactive:
                link = self._ask_link(
                    cosplay_id,
                    download_url,
                    request_link=request_link,
                    cancel=cancel,
                    on_log=on_log,
                )
                if link:
                    platform = "pikpak" if is_pikpak(link) else "terabox"
                    cache.set_link(cosplay_id, link, platform)
                    if not is_pikpak(link):
                        report = downloader.download(
                            link,
                            target,
                            cancel=cancel,
                            on_progress=on_progress,
                            on_log=on_log,
                        )
            elif download_mode == "auto":
                on_log("网盘下载失败，改为下载 CDN 预览图")
                return self._collect_previews(
                    cosplay_id,
                    raw=raw,
                    detail_url=detail_url,
                    download_url=download_url,
                    cosplay=cosplay,
                    name=name,
                    target=target,
                    cache=cache,
                    session=session,
                    cancel=cancel,
                    on_log=on_log,
                    on_progress=on_progress,
                )

        if not report.ok:
            on_log(f"作品 #{cosplay_id} 下载失败: {report.message}")
            return None

        cache.set_download(cosplay_id, target, name, 0, mode="link")
        on_log(
            f"下载完成: {report.path or target} ({human_size(int(report.size or 0))})"
        )
        # 给站点一点喘息时间，也方便用户看清日志
        self._sleep(0.5, cancel)

        return CollectedItem(
            name=name,
            local_path=self._content_root(target),
            origin=raw,
            row_key=row_key_of(raw, cosplay_id),
            meta=item_meta(cosplay, detail_url=detail_url, download_url=download_url),
        )

    def _collect_previews(
        self,
        cosplay_id: int,
        *,
        raw: str,
        detail_url: str,
        download_url: str,
        cosplay: dict[str, Any],
        name: str,
        target: Path,
        cache: GalleryEpicCache,
        session: requests.Session,
        cancel: CancelToken | None,
        on_log: Callable[[str], None],
        on_progress: Callable[[int, str], None],
    ) -> CollectedItem | None:
        """无人值守模式：直接下载公开 CDN 的 1200×800 AVIF 预览图。"""
        image_ids = [
            value
            for value in (
                str(item).strip() for item in (cosplay.get("images") or [])
            )
            if re.fullmatch(r"[A-Za-z0-9_-]+", value)
        ]
        if not image_ids:
            on_log("作品里没有可用的图片 UUID，无法下载预览图")
            return None

        target.mkdir(parents=True, exist_ok=True)
        total = len(image_ids)
        on_log(f"免验证模式：下载 {total} 张 1200×800 AVIF 预览图（不是网盘原图）")
        downloaded = 0
        failures = 0
        for index, image_id in enumerate(image_ids, start=1):
            if cancel is not None:
                cancel.raise_if_cancelled()
            dest = target / f"{index:03d}.avif"
            if not (dest.exists() and dest.stat().st_size > 0):
                try:
                    self._download_preview(
                        session,
                        f"{PREVIEW_BASE}/{image_id}",
                        dest,
                        cancel=cancel,
                    )
                except (GalleryEpicError, OSError) as exc:
                    failures += 1
                    on_log(f"预览图下载失败 {index}/{total}: {exc}")
                    on_progress(int(index / total * 100), f"{index}/{total} 张")
                    continue
            downloaded += 1
            on_progress(int(index / total * 100), f"{index}/{total} 张")

        if downloaded == 0:
            on_log(f"预览图全部下载失败（{failures} 张）")
            return None

        cache.set_download(cosplay_id, target, name, downloaded, mode="cdn")
        on_log(
            f"预览图下载完成: {downloaded}/{total} 张"
            + (f"，{failures} 张失败" if failures else "")
        )
        return CollectedItem(
            name=name,
            local_path=self._content_root(target),
            origin=raw,
            row_key=row_key_of(raw, cosplay_id),
            meta=item_meta(
                cosplay,
                detail_url=detail_url,
                download_url=download_url,
                platform="cdn",
            ),
        )

    # ---------------------------------------------------------------- 辅助

    def _ask_link(
        self,
        cosplay_id: int,
        download_url: str,
        *,
        request_link: Callable[..., str] | None,
        cancel: CancelToken | None,
        on_log: Callable[[str], None],
    ) -> str:
        """用系统默认浏览器打开下载页，并让用户把网盘链接交回来。"""
        opened = False
        try:
            opened = bool(webbrowser.open(download_url, new=2))
        except Exception:  # noqa: BLE001 - 没桌面环境时 webbrowser 也可能抛错
            opened = False
        if opened:
            on_log(f"已用系统浏览器打开下载页: {download_url}")
        else:
            on_log(f"请用浏览器打开下载页: {download_url}")
        on_log(
            f"作品 #{cosplay_id}：完成人机验证后点击 TeraBox / PikPak 按钮，"
            "复制地址栏链接粘贴回来"
        )

        if request_link is None:
            if not sys.stdin.isatty():
                on_log(
                    "当前没有交互输入方式（GUI / CLI 未提供链接输入）；"
                    "可手动把链接写入 config/state/galleryepic.json 的 links 中"
                )
                return ""
            return self._terminal_prompt(cosplay_id, cancel, on_log)

        try:
            raw = request_link(cosplay_id, download_url, cancel=cancel)
        except Cancelled:
            raise
        except Exception as exc:  # noqa: BLE001 - 输入环节失败只跳过这一套
            on_log(f"获取下载链接失败: {exc}")
            return ""
        link = extract_link(str(raw or ""))
        if link and is_galleryepic_url(link):
            on_log(
                "粘贴的是 GalleryEpic 页面地址，不是网盘链接；"
                "请复制点击 TeraBox / PikPak 按钮后打开的那个链接"
            )
            return ""
        if not link:
            on_log("没有收到有效的网盘链接")
        return link

    def _terminal_prompt(
        self,
        cosplay_id: int,
        cancel: CancelToken | None,
        on_log: Callable[[str], None],
    ) -> str:
        while True:
            if cancel is not None:
                cancel.raise_if_cancelled()
            try:
                text = input("粘贴下载链接（留空跳过）: ").strip()
            except (EOFError, KeyboardInterrupt):
                return ""
            if not text:
                return ""
            link = extract_link(text)
            if link and is_galleryepic_url(link):
                on_log(
                    f"作品 #{cosplay_id}: 这是图站页面地址，"
                    "请复制点击 TeraBox / PikPak 后打开的链接"
                )
                continue
            if link:
                return link
            on_log(f"作品 #{cosplay_id}: 没识别到链接，请粘贴完整的 http(s) 地址")

    @staticmethod
    def _download_preview(
        session: requests.Session,
        url: str,
        dest: Path,
        *,
        cancel: CancelToken | None = None,
        retries: int = 2,
    ) -> None:
        dest.parent.mkdir(parents=True, exist_ok=True)
        part = dest.with_name(dest.name + ".part")
        last_error: Exception | None = None
        for attempt in range(retries + 1):
            if cancel is not None:
                cancel.raise_if_cancelled()
            try:
                response = session.get(url, timeout=60, stream=True)
                response.raise_for_status()
                content_type = (response.headers.get("content-type") or "").lower()
                if content_type and not content_type.startswith("image/"):
                    raise GalleryEpicError(f"返回的不是图片: {content_type}")
                with part.open("wb") as handle:
                    for chunk in response.iter_content(chunk_size=256 * 1024):
                        if cancel is not None:
                            cancel.raise_if_cancelled()
                        if chunk:
                            handle.write(chunk)
                if part.stat().st_size <= 0:
                    raise GalleryEpicError("图片内容为空")
                part.replace(dest)
                return
            except (requests.RequestException, GalleryEpicError, OSError) as exc:
                last_error = exc
                try:
                    part.unlink(missing_ok=True)
                except OSError:
                    pass
                if attempt < retries:
                    time.sleep(1.0 * (attempt + 1))
        raise GalleryEpicError(f"预览图下载失败: {url}（{last_error}）")

    # ---------------------------------------------------------------- 人机验证

    def _log_line(self, message: str) -> None:
        handler = getattr(self, "_on_log", None)
        if handler is not None:
            handler(message)
        elif message:
            sys.stdout.write(message + "\n")

    def _ensure_clearance(self, session: requests.Session, url: str) -> bool:
        """开真浏览器过一次 Cloudflare，把 cf_clearance 灌进 session。

        只试一次：每个页面都弹一次浏览器会把人逼疯。失败就带着原 cookie
        继续（可能仍然被拦，最终由调用方报错）。
        """
        settings = getattr(self, "_settings", None)
        if not isinstance(settings, AppSettings):
            settings = AppSettings()
        if not bool(getattr(settings, "galleryepic_cdp_enabled", True)):
            self._log_line(
                "站点要求人机验证，但「自动过验证」是关的；"
                "可在设置里打开，或手动填 Cookie"
            )
            return False
        if getattr(self, "_cdp_tried", False):
            return False
        self._cdp_tried = True

        from . import cdp

        try:
            result = cdp.obtain(
                url,
                port=max(1024, int(getattr(settings, "galleryepic_cdp_port", 9222) or 9222)),
                prefer_browser=str(getattr(settings, "galleryepic_cdp_browser", "auto") or "auto"),
                profile_dir=STATE_DIR / "cdp-profile",
                timeout=90.0,
                cancel=getattr(self, "_cancel", None),
                on_log=self._log_line,
            )
        except cdp.CdpError as exc:
            self._log_line(f"浏览器验证未通过: {exc}")
            return False
        except Cancelled:
            raise
        except Exception as exc:  # noqa: BLE001 - 验证失败不该毁掉整次采集
            self._log_line(f"浏览器验证出错: {exc}")
            return False

        if not result.cookies and not result.user_agent:
            return False
        if result.cookies:
            session.cookies.update(result.cookies)
        if result.user_agent:
            # cf_clearance 与 UA 绑定，换成浏览器那一个才不会白拿；
            # 就算这次没种 cookie，浏览器 UA 也比裸 UA 更不容易被判定为脚本
            session.headers["User-Agent"] = result.user_agent
        has_clearance = bool(result.cookies.get("cf_clearance"))
        self._log_line(
            f"浏览器已打开过页面（{len(result.cookies)} 个 cookie"
            f"{'，含 cf_clearance' if has_clearance else '，站点未下发 cf_clearance'}），重试请求"
        )
        return True

    def _get(
        self,
        session: requests.Session,
        url: str,
        *,
        cancel: CancelToken | None = None,
        retries: int = 2,
    ) -> str:
        """取页面：撞上 Cloudflare 验证就先开浏览器过一次，再重试。"""
        last_error: Exception | None = None
        for attempt in range(retries + 1):
            if cancel is not None:
                cancel.raise_if_cancelled()
            try:
                response = session.get(url, timeout=30)
                if _is_challenge(response):
                    self._log_line(
                        f"被 Cloudflare 拦下（HTTP {response.status_code}），准备用浏览器过验证"
                    )
                    if self._ensure_clearance(session, url):
                        # 带上新 cookie 重来一次，不消耗重试次数
                        continue
                response.raise_for_status()
                return response.text
            except requests.RequestException as exc:
                last_error = exc
                if attempt < retries:
                    time.sleep(1.5 * (attempt + 1))
        raise GalleryEpicError(f"请求失败: {url}（{last_error}）")

    @staticmethod
    def _inside(path: Path, root: Path) -> bool:
        try:
            path.resolve().relative_to(root.resolve())
            return True
        except (OSError, ValueError):
            return False

    @staticmethod
    def _content_root(target: Path) -> Path:
        """只有一层子目录/压缩包时直接用它，避免流水线多套一层。"""
        try:
            children = [p for p in target.iterdir() if p.name != "__MACOSX"]
        except OSError:
            return target
        if len(children) == 1:
            only = children[0]
            if only.is_dir() or only.suffix.lower() in ARCHIVE_EXTENSIONS:
                return only
        return target

    @staticmethod
    def _sleep(seconds: float, cancel: CancelToken | None) -> None:
        deadline = time.monotonic() + max(0.0, seconds)
        while time.monotonic() < deadline:
            if cancel is not None:
                cancel.raise_if_cancelled()
            time.sleep(min(0.2, max(0.0, deadline - time.monotonic())))
